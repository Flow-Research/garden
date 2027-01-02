import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './errors'
import { getAutomation, listAutomations } from './automations'
import type { AutomationListItem } from './automations-contract'

const request = vi.fn()

vi.mock('./state', () => ({
  getApiTransport: () => ({ request }),
}))

const ITEM = {
  id: 'auto-1',
  title: 'Daily status',
  summary: 'Write the status doc',
  assignee_agent_id: 'agent-1',
  assignee_agent_name: 'Reporter',
  status: 'active',
  last_run_at: '2026-12-24T08:00:00.000Z',
  next_run_at: '2026-12-26T08:00:00.000Z',
  next_run_timezone: 'Africa/Lagos',
  missed_run_at: null,
  last_finished_status: 'failed',
  recent_runs: [
    {
      id: 'run-1',
      status: 'failed',
      triggered_at: '2026-12-24T08:00:00.000Z',
    },
  ],
} satisfies AutomationListItem

describe('automations client contract', () => {
  beforeEach(() => request.mockReset())

  it('returns a list response that matches the contract', async () => {
    request.mockResolvedValue({ ok: true, value: { automations: [ITEM] } })
    await expect(listAutomations()).resolves.toEqual({ automations: [ITEM] })
  })

  it('rejects a list response that does not match the contract', async () => {
    request.mockResolvedValue({
      ok: true,
      value: { automations: [{ ...ITEM, status: 'sleeping' }] },
    })
    const error = await listAutomations().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 502 })
  })

  it('rejects a body that is not an envelope', async () => {
    request.mockResolvedValue({ automations: [ITEM] })
    await expect(getAutomation('auto-1')).rejects.toMatchObject({
      status: 502,
    })
  })

  it('surfaces the server error message from an error envelope', async () => {
    request.mockResolvedValue({
      ok: false,
      error: { code: 'bad_request', message: 'Invalid automation query' },
    })
    await expect(listAutomations()).rejects.toMatchObject({
      message: 'Invalid automation query',
      statusText: 'bad_request',
    })
  })
})
