import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem } from '@garden/core/types'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { ApiError } from '../../../lib/api/errors'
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

const DECISION_ITEM: InboxItem = {
  ...ITEM,
  type: 'brain_proposal',
  title: 'Review a decision from a meeting',
  body: null,
  details: { proposal_type: 'decision', proposal_id: 'd' },
}

const decision = (overrides: Record<string, unknown> = {}) => ({
  id: 'd',
  claim: 'Use blue',
  sourceMeetingItemId: 'meeting-1',
  sourceMeetingTitle: 'Launch review',
  visibility: 'Only you',
  supportingPassage: 'The team chose blue.',
  links: {
    decidedByItemId: 'person-1',
    decidedByLabel: 'Ada Williams',
    aboutProjectItemId: 'project-1',
    aboutProjectLabel: 'Garden launch',
  },
  reviewVersion: 7,
  publishStatus: 'not_required',
  similarOutcome: null,
  approvedBy: null,
  approvedAt: null,
  ...overrides,
})

const renderDecision = (client = new QueryClient()) =>
  render(
    <QueryClientProvider client={client}>
      <WorkspaceIdProvider wsId="ws-1">
        <InboxControlPlane item={DECISION_ITEM} />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )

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

describe('decision review card', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows a loading state while the detail read is pending', () => {
    mocks.getDecision.mockReturnValue(new Promise(() => {}))

    renderDecision()

    expect(screen.getByRole('status').textContent).toBe('Loading decision…')
  })

  it('shows the claim, meeting, audience, passage, and link labels from the detail read', async () => {
    mocks.getDecision.mockResolvedValue(decision())

    renderDecision()

    expect(await screen.findByText('Use blue')).toBeTruthy()
    expect(screen.getByText('Launch review')).toBeTruthy()
    expect(screen.getByText('Only you')).toBeTruthy()
    expect(screen.getByText('The team chose blue.')).toBeTruthy()
    expect(screen.getByText('Ada Williams')).toBeTruthy()
    expect(screen.getByText('Garden launch')).toBeTruthy()
    expect(mocks.getDecision).toHaveBeenCalledWith('d', expect.any(AbortSignal))
  })

  it.each([
    ['rejected', 'Similar to a decision that was declined earlier.'],
    [
      'approved',
      "Similar to a decision that was approved, but its save isn't confirmed.",
    ],
    [
      'published',
      'Similar to a decision that was already approved. Approving this saves another one.',
    ],
  ])('labels a decision similar to one already %s', async (outcome, label) => {
    mocks.getDecision.mockResolvedValue(decision({ similarOutcome: outcome }))

    renderDecision()

    expect(await screen.findByText(label)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy()
  })

  it('shows no similar label without an earlier outcome or after approval', async () => {
    mocks.getDecision.mockResolvedValue(decision())
    const view = renderDecision()
    expect(await screen.findByText('Use blue')).toBeTruthy()
    expect(screen.queryByText(/Similar to a decision/)).toBeNull()
    view.unmount()

    mocks.getDecision.mockResolvedValue(
      decision({ similarOutcome: 'approved', publishStatus: 'pending' }),
    )
    renderDecision()
    expect(await screen.findByText('Saving decision…')).toBeTruthy()
    expect(screen.queryByText(/Similar to a decision/)).toBeNull()
  })

  it('says the decision is no longer available when the detail read returns 409', async () => {
    mocks.getDecision.mockRejectedValue(
      new ApiError({
        message: 'Conflict',
        status: 409,
        statusText: 'Conflict',
      }),
    )

    renderDecision()

    expect(
      await screen.findByText(
        'This decision is no longer available to review.',
      ),
    ).toBeTruthy()
  })

  it('shows a temporary error on 503 and retries the detail read', async () => {
    mocks.getDecision
      .mockRejectedValueOnce(
        new ApiError({
          message: 'Service unavailable',
          status: 503,
          statusText: 'Service Unavailable',
        }),
      )
      .mockResolvedValueOnce(decision())

    renderDecision()

    expect(
      await screen.findByText('Could not load this decision.'),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Use blue')).toBeTruthy()
    expect(mocks.getDecision).toHaveBeenCalledTimes(2)
  })

  it('sends the review version from the detail read when it saves an edit', async () => {
    mocks.getDecision.mockResolvedValue(decision())
    mocks.edit.mockResolvedValue({
      proposal: {
        id: 'd',
        claim: 'Use sky blue',
        links: decision().links,
        reviewVersion: 8,
      },
    })

    renderDecision()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Decision text' }), {
      target: { value: 'Use sky blue' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save edit' }))

    expect(await screen.findByText('Use sky blue')).toBeTruthy()
    expect(mocks.edit).toHaveBeenCalledWith({
      id: 'd',
      claim: 'Use sky blue',
      reviewVersion: 7,
      links: { decidedByItemId: 'person-1', aboutProjectItemId: 'project-1' },
    })
  })

  it('approves the decision with the review version from the detail read', async () => {
    mocks.getDecision.mockResolvedValue(decision())
    mocks.resolve.mockResolvedValue({
      ok: true,
      status: 'approved_pending_publish',
    })

    renderDecision()

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))

    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith({
        id: 'd',
        action: 'approve',
        reviewVersion: 7,
      }),
    )
  })

  it('shows the saving state while publish_status is pending', async () => {
    mocks.getDecision.mockResolvedValue(
      decision({
        publishStatus: 'pending',
        approvedBy: 'Ada Williams',
        approvedAt: '2026-12-21T13:30:00.000Z',
      }),
    )

    renderDecision()

    expect(await screen.findByText('Saving decision…')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows Retry on the open card when publishing fails after approval', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const approved = {
      approvedBy: 'Ada Williams',
      approvedAt: '2026-12-21T13:30:00.000Z',
    }
    mocks.getDecision
      .mockResolvedValueOnce(decision())
      .mockResolvedValueOnce(
        decision({ publishStatus: 'pending', ...approved }),
      )
      .mockResolvedValue(decision({ publishStatus: 'failed', ...approved }))
    mocks.resolve.mockResolvedValue({
      ok: true,
      status: 'approved_pending_publish',
    })

    renderDecision()

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Saving decision…')).toBeTruthy()

    await vi.advanceTimersByTimeAsync(15_000)

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(
      screen.getByText(
        "Couldn't save decision. Retry with the same approved version.",
      ),
    ).toBeTruthy()
    const calls = mocks.getDecision.mock.calls.length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.getDecision.mock.calls.length).toBe(calls)
    vi.useRealTimers()
  })

  it('shows the publish failure and retries the same approved version', async () => {
    mocks.getDecision.mockResolvedValue(
      decision({
        publishStatus: 'failed',
        approvedBy: 'Ada Williams',
        approvedAt: '2026-12-21T13:30:00.000Z',
      }),
    )
    mocks.resolve.mockResolvedValue({
      ok: true,
      status: 'approved_pending_publish',
    })

    renderDecision()

    expect(
      await screen.findByText(
        "Couldn't save decision. Retry with the same approved version.",
      ),
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() =>
      expect(mocks.resolve).toHaveBeenCalledWith({
        id: 'd',
        action: 'approve',
        reviewVersion: 7,
      }),
    )
  })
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
