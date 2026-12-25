import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import {
  decideAnalysisKeys,
  type Automation,
  type AutomationDetailResponse,
  type AutomationRun,
  type AutomationTrigger,
  type DecideAnalysis,
} from '@/lib/api'
import { workspaceKeys } from '@/lib/workspace/queries'
import { toast } from 'sonner'
import { AutomationDetailPage } from './automation-detail-page'
import { automationKeys } from './queries'

const mocks = vi.hoisted(() => ({
  deleteAutomation: vi.fn(),
  deleteAutomationTrigger: vi.fn(),
  updateAutomation: vi.fn(),
}))

vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  api: {
    getAutomation: vi.fn(),
    listAutomationRuns: vi.fn(async () => []),
    listAgents: vi.fn(async () => []),
    deleteAutomation: mocks.deleteAutomation,
    deleteAutomationTrigger: mocks.deleteAutomationTrigger,
    updateAutomation: mocks.updateAutomation,
  },
}))
vi.mock('@/lib/workspace/hooks', () => ({
  useActorName: () => ({
    getActorName: () => 'Ada',
    getActorInitials: () => 'A',
    getActorAvatarUrl: () => null,
  }),
}))

const WS_ID = 'ws-1'

const AUTOMATION = {
  id: 'auto-1',
  workspace_id: WS_ID,
  project_id: null,
  title: 'Nightly triage',
  description: null,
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

const TRIGGER = {
  id: 'trigger-1',
  automation_id: 'auto-1',
  kind: 'schedule',
  enabled: true,
  label: null,
  cron_expression: '0 9 * * *',
  timezone: 'UTC',
  next_run_at: null,
  last_fired_at: null,
  created_at: null,
  updated_at: null,
} satisfies AutomationTrigger

let queryClient: QueryClient

function renderPage(onDeleted = vi.fn(), runs: AutomationRun[] = []) {
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  })
  const detail: AutomationDetailResponse = {
    automation: AUTOMATION,
    triggers: [TRIGGER],
    runs,
    run_token_budget: 2_000_000,
  }
  queryClient.setQueryData(automationKeys.detail(WS_ID, 'auto-1'), detail)
  queryClient.setQueryData(automationKeys.runs(WS_ID, 'auto-1', false), runs)
  queryClient.setQueryData(workspaceKeys.agents(WS_ID), [])
  render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceIdProvider wsId={WS_ID}>
        <AutomationDetailPage automationId="auto-1" onDeleted={onDeleted} />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
  return onDeleted
}

describe('AutomationDetailPage deletes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('asks before deleting the automation', async () => {
    mocks.deleteAutomation.mockResolvedValue(undefined)
    const onDeleted = renderPage()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete workflow' }),
    )
    expect(mocks.deleteAutomation).not.toHaveBeenCalled()

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(
      Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent === 'Delete workflow',
      ) ?? dialog,
    )

    await waitFor(() => expect(onDeleted).toHaveBeenCalled())
    expect(mocks.deleteAutomation).toHaveBeenCalledTimes(1)
  })

  it('asks before deleting a trigger and does nothing on cancel', async () => {
    renderPage()

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete trigger' }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.deleteAutomationTrigger).not.toHaveBeenCalled()
  })

  it('keeps edits when the automation refetches while the dialog is open', async () => {
    renderPage()
    fireEvent.click(
      (await screen.findAllByRole('button', { name: 'Edit' }))[0]!,
    )
    // Found by its label: the fields used to have no accessible name.
    const name = await screen.findByLabelText('Name')
    expect(name).toHaveValue('Nightly triage')
    expect(screen.getByLabelText('Prompt')).toBeInTheDocument()
    fireEvent.change(name, { target: { value: 'Nightly triage v2' } })

    act(() => {
      queryClient.setQueryData(automationKeys.detail(WS_ID, 'auto-1'), {
        automation: { ...AUTOMATION, status: 'paused' },
        triggers: [TRIGGER],
        runs: [],
        run_token_budget: 2_000_000,
      } satisfies AutomationDetailResponse)
    })

    // Wait for the refetched automation to reach the page before checking.
    await waitFor(() =>
      expect(
        screen.getByRole('switch', { name: 'On', hidden: true }),
      ).not.toBeChecked(),
    )
    expect(screen.getByDisplayValue('Nightly triage v2')).toBeTruthy()
  })
})

describe('AutomationDetailPage on and off', () => {
  beforeEach(() => vi.clearAllMocks())

  it('locks the switch while turning off and says when it worked', async () => {
    let finish: () => void = () => {}
    mocks.updateAutomation.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ...AUTOMATION, status: 'paused' })
        }),
    )
    const success = vi.spyOn(toast, 'success')
    renderPage()

    fireEvent.click(screen.getByRole('switch', { name: 'On' }))
    const toggle = screen.getByRole('switch', { name: 'On' })
    await waitFor(() => expect(toggle).toHaveAttribute('aria-disabled', 'true'))
    fireEvent.click(toggle)
    expect(mocks.updateAutomation).toHaveBeenCalledTimes(1)

    finish()
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith('Workflow turned off'),
    )
  })

  it('says when turning off failed', async () => {
    mocks.updateAutomation.mockRejectedValue(new Error('Server unavailable'))
    const error = vi.spyOn(toast, 'error')
    renderPage()

    fireEvent.click(screen.getByRole('switch', { name: 'On' }))

    await waitFor(() =>
      expect(error).toHaveBeenCalledWith('Server unavailable'),
    )
    expect(screen.getByRole('switch', { name: 'On' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    )
  })
})

describe('AutomationDetailPage Decide card', () => {
  it('shows typed failure copy and preserves legacy failure text', async () => {
    const run = (
      id: string,
      failure: AutomationRun['failure'],
      reason: string,
    ): AutomationRun => ({
      id,
      automation_id: 'auto-1',
      trigger_id: null,
      source: 'manual',
      status: 'failed',
      run_id: id,
      triggered_at: null,
      completed_at: null,
      failure_reason: reason,
      failure,
      trigger_payload: null,
      created_at: null,
      decide_analysis_run_ids: [],
      total_tokens: null,
      step_count: null,
    })
    renderPage(vi.fn(), [
      run('typed', { cause: 'no_output' }, 'no_output'),
      run('legacy', null, 'Legacy failure reason'),
    ])

    expect(
      await screen.findByText(
        /Failed · the automation finished without producing any output/,
      ),
    ).toBeTruthy()
    expect(
      screen.getByText(
        /Add more detail to the automation's instructions and run it again\./,
      ),
    ).toBeTruthy()
    expect(screen.getByText('Legacy failure reason')).toBeTruthy()
  })

  it('shows the Decide card for a run waiting on an analysis', async () => {
    const run = {
      id: 'run-1',
      automation_id: 'auto-1',
      trigger_id: null,
      source: 'manual',
      status: 'running',
      run_id: 'run-1',
      triggered_at: null,
      completed_at: null,
      failure_reason: null,
      failure: null,
      trigger_payload: null,
      created_at: null,
      decide_analysis_run_ids: ['decide-1'],
      total_tokens: null,
      step_count: null,
    } satisfies AutomationRun
    const decide: DecideAnalysis = {
      runId: 'decide-1',
      status: 'running',
      progress: { message: 'Comparing regions' },
      error: null,
      files: [],
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
    }
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    queryClient.setQueryData(automationKeys.detail(WS_ID, 'auto-1'), {
      automation: AUTOMATION,
      triggers: [],
      runs: [run],
      run_token_budget: 2_000_000,
    } satisfies AutomationDetailResponse)
    queryClient.setQueryData(automationKeys.runs(WS_ID, 'auto-1', false), [run])
    queryClient.setQueryData(workspaceKeys.agents(WS_ID), [])
    queryClient.setQueryData(decideAnalysisKeys.run('decide-1'), decide)
    render(
      <QueryClientProvider client={queryClient}>
        <WorkspaceIdProvider wsId={WS_ID}>
          <AutomationDetailPage automationId="auto-1" onDeleted={vi.fn()} />
        </WorkspaceIdProvider>
      </QueryClientProvider>,
    )

    expect(await screen.findByText('Comparing regions')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })
})
