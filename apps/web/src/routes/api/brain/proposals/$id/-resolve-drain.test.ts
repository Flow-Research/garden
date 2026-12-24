import { Result } from 'better-result'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppRequestContext } from '@/lib/server/context'
import type * as ControlPlane from '@/lib/server/control-plane'
import { bindAppEnv, type AppEnv } from '@/lib/server/env'
import { resolveBrainProposal } from './resolve'

const mockContext = vi.hoisted(() => vi.fn())
const mockWorkspace = vi.hoisted(() => vi.fn())
const mockReview = vi.hoisted(() => vi.fn())
const mockDrain = vi.hoisted(() => vi.fn())

vi.mock('@/lib/server/context', () => ({
  requireAppRequestContext: mockContext,
}))
vi.mock('@/lib/server/control-plane', async (importOriginal) => {
  const actual = await importOriginal<typeof ControlPlane>()
  return { ...actual, requireWorkspaceContext: mockWorkspace }
})
vi.mock('@/lib/server/brain-publish/review', () => ({
  resolveMeetingReview: mockReview,
}))
vi.mock('@/lib/server/brain-publish/run', () => ({
  runBrainPublishDrain: mockDrain,
}))

const ownerId = '00000000-0000-4000-8000-000000000003'
const workspaceId = '00000000-0000-4000-8000-000000000001'
const proposalId = '00000000-0000-4000-8000-000000000002'
const row = {
  id: proposalId,
  workspaceId,
  proposalType: 'decision',
  assignedReviewerId: ownerId,
  status: 'pending',
  scope: { kind: 'org' },
}

async function post(action: 'approve' | 'reject', calls: string[]) {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [row] }),
      }),
    }),
  }
  mockContext.mockReturnValueOnce({
    db: async () => db,
    env: {},
    waitUntil: (promise: Promise<unknown>) => {
      calls.push('waitUntil')
      void promise
    },
  })
  mockWorkspace.mockResolvedValueOnce({
    session: { user: { id: ownerId } },
    workspaceId,
  })
  mockReview.mockImplementationOnce(async () => {
    calls.push(`resolved:${action}`)
    return Result.ok({
      status: action === 'approve' ? 'approved_pending_publish' : 'rejected',
    })
  })
  return resolveBrainProposal({
    context: {} as AppRequestContext,
    request: new Request('https://garden.test/resolve', {
      method: 'POST',
      body: JSON.stringify({ action, reviewVersion: 0 }),
    }),
    params: { id: proposalId },
  })
}

describe('meeting proposal publication trigger', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    bindAppEnv({ HELIX_URL: 'http://localhost:6968' } as AppEnv)
  })

  it('starts the drain after approval and skips it after rejection', async () => {
    const calls: string[] = []
    mockDrain.mockResolvedValue(Result.ok({ claimed: 1, published: 1 }))

    expect((await post('approve', calls)).status).toBe(200)
    expect((await post('reject', calls)).status).toBe(200)

    expect(calls).toEqual(['resolved:approve', 'waitUntil', 'resolved:reject'])
    expect(mockDrain).toHaveBeenCalledOnce()
    expect(mockDrain).toHaveBeenCalledWith({}, workspaceId)
  })
})
