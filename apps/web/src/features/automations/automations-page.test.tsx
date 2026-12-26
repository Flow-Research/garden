import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import type { AutomationListItem } from '@/lib/api'
import { AutomationsPage } from './automations-page'

const listAutomations = vi.fn()

vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  api: {
    listAutomations: () => listAutomations(),
    listAgents: vi.fn(async () => []),
  },
}))

const BASE = {
  assignee_agent_id: 'agent-1',
  assignee_agent_name: 'Reporter',
  status: 'active',
  summary: null,
  last_run_at: null,
  next_run_at: null,
  next_run_timezone: null,
  missed_run_at: null,
  last_finished_status: null,
  recent_runs: [],
} satisfies Omit<AutomationListItem, 'id' | 'title'>

const run = (id: string, status: AutomationListItem['last_finished_status']) =>
  ({
    id,
    status: status ?? 'completed',
    triggered_at: '2026-12-24T08:00:00.000Z',
  }) as const

const FAILING: AutomationListItem = {
  ...BASE,
  id: 'failing',
  title: 'Status report',
  summary: 'Write the status doc',
  next_run_at: '2026-12-26T08:00:00.000Z',
  next_run_timezone: 'UTC',
  last_run_at: '2026-12-24T08:00:00.000Z',
  last_finished_status: 'failed',
  recent_runs: [
    run('r7', 'failed'),
    run('r6', 'running'),
    run('r5', 'skipped'),
    run('r4', 'cancelled'),
    run('r3', 'completed'),
    run('r2', 'queued'),
    run('r1', 'pending'),
  ],
}
const QUIET_NEVER_RAN: AutomationListItem = {
  ...BASE,
  id: 'quiet',
  title: 'Meeting notes',
  missed_run_at: '2026-12-25T08:00:00.000Z',
}
const PAUSED: AutomationListItem = {
  ...BASE,
  id: 'paused',
  title: 'Old digest',
  status: 'paused',
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceIdProvider wsId="ws-1">
        <AutomationsPage />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
}

describe('AutomationsPage', () => {
  beforeEach(() => {
    listAutomations.mockReset()
  })

  it('shows a loading state', () => {
    listAutomations.mockReturnValue(new Promise(() => {}))
    renderPage()
    expect(screen.getByLabelText('Loading workflows')).toBeInTheDocument()
  })

  it('shows an error state with retry, including when access is refused', async () => {
    listAutomations.mockImplementation(() =>
      Promise.reject(new Error('403 Forbidden')),
    )
    renderPage()
    expect(
      await screen.findByText('Could not load workflows.'),
    ).toBeInTheDocument()
  })

  it('shows templates when there are no workflows', async () => {
    listAutomations.mockResolvedValue({ automations: [] })
    renderPage()
    expect(await screen.findByText('No workflows yet')).toBeInTheDocument()
    expect(screen.getByText('Start from scratch')).toBeInTheDocument()
  })

  it('shows status labels, schedule line and the run squares with text', async () => {
    listAutomations.mockResolvedValue({
      automations: [FAILING, QUIET_NEVER_RAN, PAUSED],
    })
    renderPage()

    const failing = (await screen.findByText('Status report')).closest('a')!
    expect(
      within(failing).getByText('Last finished run failed'),
    ).toBeInTheDocument()
    expect(
      within(failing).getByText('Write the status doc'),
    ).toBeInTheDocument()
    expect(
      within(failing).getByText(/Runs as Reporter · Next run/),
    ).toBeInTheDocument()
    const squares = within(failing).getByRole('list', {
      name: 'Last 7 runs, oldest first',
    })
    expect(
      within(squares)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      'Starting',
      'Queued',
      'Finished',
      'Cancelled',
      'Skipped',
      'Running',
      'Failed',
    ])

    const quiet = screen.getByText('Meeting notes').closest('a')!
    expect(
      within(quiet).getByText('On, but it has never run'),
    ).toBeInTheDocument()
    expect(within(quiet).getByText('No runs yet')).toBeInTheDocument()

    const paused = screen.getByText('Old digest').closest('a')!
    expect(within(paused).getByText('Off')).toBeInTheDocument()
    expect(
      within(paused).getByText('Runs as Reporter · Off'),
    ).toBeInTheDocument()
  })

  it('counts and filters failing and quiet workflows', async () => {
    listAutomations.mockResolvedValue({
      automations: [FAILING, QUIET_NEVER_RAN, PAUSED],
    })
    renderPage()
    await screen.findByText('Status report')

    expect(screen.getByRole('button', { name: 'All 3' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    fireEvent.click(screen.getByRole('button', { name: 'Failing 1' }))
    expect(screen.getByText('Status report')).toBeInTheDocument()
    expect(screen.queryByText('Meeting notes')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Gone quiet 1' }))
    expect(screen.getByText('Meeting notes')).toBeInTheDocument()
    expect(screen.queryByText('Status report')).not.toBeInTheDocument()
  })
})
