import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './$runId'

const { requireAutomation, requireWorkspaceAccess, loadAutomationRun } =
  vi.hoisted(() => ({
    requireAutomation: vi.fn(),
    requireWorkspaceAccess: vi.fn(),
    loadAutomationRun: vi.fn(),
  }))

vi.mock('@/lib/server/env', () => ({ appEnv: {} }))
vi.mock('@/lib/server/control-plane', () => ({
  notFound: (error: string) => Response.json({ error }, { status: 404 }),
  requireWorkspaceAccess,
}))
vi.mock('@/lib/server/automations', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  requireAutomation,
}))
vi.mock('@/lib/server/automation-run-detail', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  loadAutomationRun,
}))

const AUTOMATION = { id: 'auto-1', workspaceId: 'ws-1', title: 'Daily status' }
const RUN = {
  id: 'run-1',
  automationId: 'auto-1',
  triggerId: null,
  source: 'manual',
  status: 'completed',
  workflowInstanceId: null,
  triggeredAt: new Date('2026-12-24T05:08:00Z'),
  completedAt: null,
  failureReason: null,
  triggerPayload: null,
  createdAt: null,
  resultJson: {
    observability: {
      trace: [
        {
          kind: 'tool_finished',
          step: 0,
          toolName: 'brain_search',
          ok: true,
        },
      ],
    },
  },
  usageJson: null,
  decideAnalysisRunIds: [],
}

function get() {
  const handlers = Route.options.server?.handlers
  if (!handlers || typeof handlers === 'function')
    throw new Error('Expected run handlers')
  const handle = handlers.GET as (input: {
    params: { id: string; runId: string }
    request: Request
  }) => Promise<Response>
  return handle({
    params: { id: 'auto-1', runId: 'run-1' },
    request: new Request(
      'https://garden.test/api/automations/auto-1/runs/run-1',
    ),
  })
}

describe('GET /api/automations/$id/runs/$runId', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    requireAutomation.mockResolvedValue({
      isErr: () => false,
      value: AUTOMATION,
    })
    loadAutomationRun.mockResolvedValue({ isErr: () => false, value: RUN })
  })

  it('applies the workflow access check and stops before loading the run', async () => {
    requireWorkspaceAccess.mockResolvedValue(
      Response.json({ error: 'Forbidden' }, { status: 403 }),
    )
    const response = await get()
    expect(response.status).toBe(403)
    expect(requireWorkspaceAccess).toHaveBeenCalledWith(
      expect.any(Request),
      'ws-1',
    )
    expect(loadAutomationRun).not.toHaveBeenCalled()
  })

  it('returns not found for a run of another workflow', async () => {
    requireWorkspaceAccess.mockResolvedValue({})
    loadAutomationRun.mockResolvedValue({ isErr: () => false, value: null })
    expect((await get()).status).toBe(404)
  })

  it('returns the run and its steps in the contract shape', async () => {
    requireWorkspaceAccess.mockResolvedValue({})
    const response = await get()
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      ok: boolean
      value: { steps: unknown[]; automation: { title: string } }
    }
    expect(body.ok).toBe(true)
    expect(body.value.automation.title).toBe('Daily status')
    expect(body.value.steps).toHaveLength(1)
    expect(loadAutomationRun).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: 'auto-1', runId: 'run-1' }),
    )
  })
})
