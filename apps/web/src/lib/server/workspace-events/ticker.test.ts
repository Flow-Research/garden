import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getAgentByName: vi.fn(),
  ensureScheduled: vi.fn(),
}))

vi.mock('agents', () => ({
  Agent: class {},
  getAgentByName: mocks.getAgentByName,
}))
vi.mock('./run', () => ({
  runWorkspaceEventDrain: vi.fn(),
  logWorkspaceEventDrainFailure: vi.fn(),
}))

const { ensureWorkspaceEventTicker, WORKSPACE_EVENT_TICKER_NAME } =
  await import('./ticker')

const namespace = {} as never

const armedEvents = (calls: readonly (readonly unknown[])[]) =>
  calls
    .map(([record]) => record as Record<string, unknown>)
    .filter((record) => record.event === 'workspace_event.ticker_armed')

describe('ensureWorkspaceEventTicker', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    mocks.getAgentByName.mockReset()
    mocks.ensureScheduled.mockReset()
  })

  it('arms the one ticker at the target interval and logs that it armed', async () => {
    mocks.getAgentByName.mockResolvedValue({
      ensureScheduled: mocks.ensureScheduled,
    })
    mocks.ensureScheduled.mockResolvedValue({ armed: true })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    const result = await ensureWorkspaceEventTicker({
      WORKSPACE_EVENT_TICKER: namespace,
      DEPLOY_TARGET: 'staging',
    })

    expect(result.isOk()).toBe(true)
    expect(mocks.getAgentByName).toHaveBeenCalledWith(
      namespace,
      WORKSPACE_EVENT_TICKER_NAME,
    )
    expect(mocks.ensureScheduled).toHaveBeenCalledWith(2)
    expect(armedEvents(info.mock.calls)).toEqual([
      expect.objectContaining({ tick_seconds: 2 }),
    ])
  })

  it('leaves targets without a ticker alone', async () => {
    for (const target of ['preview', 'eval', undefined] as const) {
      const result = await ensureWorkspaceEventTicker({
        WORKSPACE_EVENT_TICKER: namespace,
        DEPLOY_TARGET: target,
      })
      expect(result.isOk()).toBe(true)
    }
    expect(mocks.getAgentByName).not.toHaveBeenCalled()
  })

  it('returns an error instead of throwing when arming fails', async () => {
    mocks.getAgentByName.mockRejectedValue(new Error('namespace down'))

    const result = await ensureWorkspaceEventTicker({
      WORKSPACE_EVENT_TICKER: namespace,
      DEPLOY_TARGET: 'staging',
    })

    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error._tag).toBe('WorkspaceEventTickerError')
    }
  })
})
