import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '@garden/core/types'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { InboxControlPlane } from './inbox-control-plane'

const mocks = vi.hoisted(() => ({
  listConnections: vi.fn(),
  edit: vi.fn(),
  resolve: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  listConnections: mocks.listConnections,
  api: {
    editBrainProposal: mocks.edit,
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
              review_version: version,
            },
          }}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>
  )
  const ui = render(show('not_required'))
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
  ui.rerender(show('pending', '1'))
  expect(screen.getByText('Saving decision…')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
  ui.rerender(show('failed', '1'))
  expect(screen.queryAllByRole('button')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(mocks.resolve).toHaveBeenCalledTimes(2))
})
