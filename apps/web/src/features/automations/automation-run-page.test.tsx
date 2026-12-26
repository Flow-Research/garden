import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import {
  ApiError,
  type AutomationRun,
  type AutomationRunDetailResponse,
} from '@/lib/api'
import { AutomationRunPage } from './automation-run-page'

const getAutomationRun = vi.fn()

vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  api: {
    getAutomationRun: (automationId: string, runId: string) =>
      getAutomationRun(automationId, runId),
  },
}))

function run(
  status: AutomationRun['status'],
  extra: Partial<AutomationRun> = {},
): AutomationRun {
  return {
    id: 'run-1',
    automation_id: 'auto-1',
    trigger_id: null,
    source: 'manual',
    status,
    run_id: 'run-1',
    triggered_at: '2026-12-24T05:08:00.000Z',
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

function detail(
  value: AutomationRun,
  extra: Partial<AutomationRunDetailResponse> = {},
): AutomationRunDetailResponse {
  return {
    automation: { id: 'auto-1', title: 'Daily status' },
    run: value,
    steps: [],
    run_token_budget: 2_000_000,
    cached_input_share: null,
    ...extra,
  }
}

function renderPage() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WorkspaceIdProvider wsId="ws-1">
        <AutomationRunPage automationId="auto-1" runId="run-1" />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
}

describe('AutomationRunPage', () => {
  beforeEach(() => {
    getAutomationRun.mockReset()
  })

  it('shows a failed run with its saved numbers and steps', async () => {
    getAutomationRun.mockResolvedValue(
      detail(
        run('failed', {
          failure: { cause: 'run_token_budget_exceeded' },
          total_tokens: 2_087_264,
          step_count: 3,
        }),
        {
          cached_input_share: 0.92,
          steps: [
            {
              step: 0,
              tokens: 1200,
              tools: [
                {
                  connector: 'GitHub',
                  action: 'list pull requests',
                  ok: true,
                  error_type: null,
                  duration_ms: 10,
                },
              ],
            },
            {
              step: 1,
              tokens: 178_000,
              tools: [
                {
                  connector: null,
                  action: 'brain search',
                  ok: false,
                  error_type: 'TypeError',
                  duration_ms: null,
                },
              ],
            },
          ],
        },
      ),
    )
    renderPage()

    expect(await screen.findByText('Failed')).toBeInTheDocument()
    expect(
      screen.getByText('The run hit its limit of 2 million tokens.'),
    ).toBeInTheDocument()
    expect(screen.getByText('2,087,264')).toBeInTheDocument()
    expect(screen.getByText(/^Reached the .+ limit$/)).toBeInTheDocument()
    expect(screen.getByText('GitHub · list pull requests')).toBeInTheDocument()
    expect(screen.getByText(/· failed \(TypeError\)/)).toBeInTheDocument()
    expect(
      screen.getByText('Stopped: the run hit its limit of 2 million tokens'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Daily status' })).toBeTruthy()
  })

  it.each([
    ['completed', 'Doc updated'],
    ['skipped', 'Skipped because another run was still going.'],
    ['cancelled', 'The run was cancelled.'],
    ['running', 'This run is still going. This page updates on its own.'],
    ['queued', 'This run is still going. This page updates on its own.'],
    ['pending', 'This run is still going. This page updates on its own.'],
  ] as const)('says what happened for a %s run', async (status, text) => {
    getAutomationRun.mockResolvedValue(
      detail(run(status, { result_json: { output: 'Doc updated' } })),
    )
    renderPage()
    expect(await screen.findByText(text)).toBeInTheDocument()
  })

  it('says when a run saved no steps', async () => {
    getAutomationRun.mockResolvedValue(detail(run('failed')))
    renderPage()
    expect(
      await screen.findByText('No steps were saved for this run.'),
    ).toBeInTheDocument()
  })

  it('shows a loading state', () => {
    getAutomationRun.mockReturnValue(new Promise(() => {}))
    renderPage()
    expect(screen.getByLabelText('Loading run')).toBeInTheDocument()
  })

  it('shows a retry when the response does not match the contract', async () => {
    getAutomationRun.mockImplementation(() =>
      Promise.reject(
        new ApiError({ message: 'bad', status: 502, statusText: '' }),
      ),
    )
    renderPage()
    expect(
      await screen.findByText('Could not load this run.'),
    ).toBeInTheDocument()
  })

  it('shows not found to someone without access to the workflow', async () => {
    getAutomationRun.mockImplementation(() =>
      Promise.reject(
        new ApiError({ message: 'Forbidden', status: 403, statusText: '' }),
      ),
    )
    renderPage()
    expect(await screen.findByText('Run not found')).toBeInTheDocument()
  })
})
