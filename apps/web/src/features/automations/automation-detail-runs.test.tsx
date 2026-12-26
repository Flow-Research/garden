import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import {
  ApiError,
  type Automation,
  type AutomationDetailResponse,
  type AutomationRun,
} from '@/lib/api'
import { workspaceKeys } from '@/lib/workspace/queries'
import { AutomationDetailPage } from './automation-detail-page'
import { automationKeys } from './queries'

const getAutomation = vi.fn()
const listAutomationRuns = vi.fn(async (): Promise<AutomationRun[]> => [])
const triggerAutomation = vi.fn()
const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
)

vi.mock('sonner', () => ({ toast }))

vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  api: {
    getAutomation: (id: string) => getAutomation(id),
    listAutomationRuns: () => listAutomationRuns(),
    triggerAutomation: (id: string) => triggerAutomation(id),
    listAgents: vi.fn(async () => []),
  },
}))
vi.mock('@/lib/workspace/hooks', () => ({
  useActorName: () => ({
    getActorName: () => 'Reporter',
    getActorInitials: () => 'R',
    getActorAvatarUrl: () => null,
  }),
}))

const WS_ID = 'ws-1'

const AUTOMATION = {
  id: 'auto-1',
  workspace_id: WS_ID,
  project_id: null,
  title: 'Daily status',
  description: 'Write the status doc.\nThen stop.',
  assignee_agent_id: 'agent-1',
  priority: 'medium',
  status: 'active',
  concurrency_policy: 'skip',
  last_run_at: null,
  created_by: 'user-1',
  created_at: null,
  updated_at: null,
  system_prompt: null,
  input_schema: null,
  context_sources: null,
  output_config: null,
  execution_config: null,
  notification_config: null,
  scheduling_config: null,
  tags: [],
  category: null,
  template_source: null,
  next_run_at: null,
  run_count: 0,
  success_count: 0,
  failure_count: 0,
  skip_count: 0,
  avg_duration_ms: null,
  updated_by: null,
  metadata: null,
} satisfies Automation

function run(
  id: string,
  status: AutomationRun['status'],
  extra: Partial<AutomationRun> = {},
): AutomationRun {
  return {
    id,
    automation_id: 'auto-1',
    trigger_id: null,
    source: 'schedule',
    status,
    run_id: id,
    triggered_at: '2026-12-24T08:00:00.000Z',
    completed_at: null,
    failure_reason: null,
    failure: null,
    trigger_payload: null,
    created_at: null,
    decide_analysis_run_ids: [],
    total_tokens: null,
    step_count: null,
    ...extra,
  }
}

function renderSeeded(runs: AutomationRun[]) {
  renderSeededWith(AUTOMATION, runs)
}

function renderSeededWith(automation: Automation, runs: AutomationRun[]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  queryClient.setQueryData(automationKeys.detail(WS_ID, 'auto-1'), {
    automation,
    triggers: [],
    runs,
    run_token_budget: 2_000_000,
  } satisfies AutomationDetailResponse)
  queryClient.setQueryData(automationKeys.runs(WS_ID, 'auto-1', false), runs)
  queryClient.setQueryData(workspaceKeys.agents(WS_ID), [])
  renderWith(queryClient)
}

function renderWith(queryClient: QueryClient) {
  render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceIdProvider wsId={WS_ID}>
        <AutomationDetailPage automationId="auto-1" />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
}

function renderFetched() {
  renderWith(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
}

describe('AutomationDetailPage runs and setup', () => {
  it('names each run status with a plain reason and its saved numbers', async () => {
    renderSeeded([
      run('failed', 'failed', {
        source: 'manual',
        failure: { cause: 'run_token_budget_exceeded' },
        failure_reason: 'run_token_budget_exceeded',
        total_tokens: 2_087_264,
        step_count: 17,
      }),
      run('skipped', 'skipped'),
      run('done', 'completed', { result_json: { output: 'Doc updated' } }),
      run('running', 'running'),
      run('queued', 'queued'),
      run('pending', 'pending'),
      run('cancelled', 'cancelled'),
      run('replaced', 'cancelled', {
        failure_reason: 'replaced_by_automation',
      }),
    ])
    const runs = await screen.findByRole('region', { name: 'Runs' })
    expect(
      within(runs).getByText(
        'Failed · the run hit its limit of 2 million tokens',
      ),
    ).toBeInTheDocument()
    expect(
      within(runs).getByText(/Run now · 17 steps · 2\.1M tokens/),
    ).toBeInTheDocument()
    expect(
      within(runs).getByText('Skipped · another run was still going'),
    ).toBeInTheDocument()
    expect(within(runs).getByText('Finished')).toBeInTheDocument()
    expect(within(runs).getByText('Doc updated')).toBeInTheDocument()
    for (const label of ['Running', 'Queued', 'Starting', 'Cancelled'])
      expect(within(runs).getByText(label)).toBeInTheDocument()

    expect(
      within(runs).getByText('Cancelled · a newer run replaced it'),
    ).toBeInTheDocument()
    expect(screen.getByText('The last run used all of it.')).toBeInTheDocument()
  })

  it('says when the usage comes from an older run', async () => {
    renderSeeded([
      run('newest', 'failed', { failure: { cause: 'no_output' } }),
      run('older', 'completed', { total_tokens: 40_000, step_count: 3 }),
    ])
    expect(
      await screen.findByText(
        'The last run with saved usage used 40.0k tokens.',
      ),
    ).toBeInTheDocument()
  })

  it('shows a retry when the runs fail to load', async () => {
    getAutomation.mockResolvedValue({
      automation: AUTOMATION,
      triggers: [],
      runs: [],
      run_token_budget: 2_000_000,
    } satisfies AutomationDetailResponse)
    listAutomationRuns.mockRejectedValueOnce(new Error('Server unavailable'))
    renderFetched()
    expect(await screen.findByText('Could not load runs.')).toBeInTheDocument()
    expect(
      screen.queryByText('No runs yet. Use Run now to start one.'),
    ).not.toBeInTheDocument()
  })

  it('says a skipped Run now did not start', async () => {
    triggerAutomation.mockResolvedValue(run('skip-1', 'skipped'))
    renderSeeded([])
    fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        'Not started: another run was still going',
      ),
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('explains why Run now is off', async () => {
    renderSeededWith({ ...AUTOMATION, status: 'paused' }, [])
    expect(
      await screen.findByRole('button', { name: 'Run now' }),
    ).toHaveAccessibleDescription('Turn the workflow on to run it.')
  })

  it('shows a workflow that has never run', async () => {
    renderSeeded([])
    expect(
      await screen.findByText('No runs yet. Use Run now to start one.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('No schedule. It runs only when someone uses Run now.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('If a run is still going, the next one is skipped.'),
    ).toBeInTheDocument()
    expect(screen.getByText(/Write the status doc\./)).toBeInTheDocument()
  })

  it('shows a loading state', () => {
    getAutomation.mockReturnValue(new Promise(() => {}))
    renderFetched()
    expect(screen.queryByText('Daily status')).not.toBeInTheDocument()
    expect(screen.queryByText('Workflow not found')).not.toBeInTheDocument()
  })

  it('shows a retry when the response does not match the contract', async () => {
    getAutomation.mockImplementation(() =>
      Promise.reject(
        new ApiError({
          message: 'The server sent a workflow response Garden could not read.',
          status: 502,
          statusText: 'Invalid Automation Response',
        }),
      ),
    )
    renderFetched()
    expect(
      await screen.findByText('Could not load this workflow.'),
    ).toBeInTheDocument()
  })

  it('shows not found to someone without access', async () => {
    getAutomation.mockImplementation(() =>
      Promise.reject(
        new ApiError({ message: 'Forbidden', status: 403, statusText: '' }),
      ),
    )
    renderFetched()
    expect(await screen.findByText('Workflow not found')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Run now/ }),
    ).not.toBeInTheDocument()
  })
})
