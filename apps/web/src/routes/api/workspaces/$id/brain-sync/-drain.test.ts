import { Result } from 'better-result'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppRequestContext } from '@/lib/server/context'
import { BrainSyncDrainError } from '@/lib/server/brain-sync/run'
import { invokeRouteHandler } from '@/test/route-handler'
import { Route } from './drain'

const mocks = vi.hoisted(() => ({
  requireWorkspaceMember: vi.fn(),
  logBrainSyncDrainFailure: vi.fn(),
  runBrainSyncDrain: vi.fn(),
  runBrainPublishDrain: vi.fn(),
}))

vi.mock('@/lib/server/brain-publish/run', () => ({
  runBrainPublishDrain: mocks.runBrainPublishDrain,
}))

vi.mock('@/lib/server/workspace-permissions', () => ({
  requireWorkspaceMember: mocks.requireWorkspaceMember,
}))

vi.mock('@/lib/server/brain-sync/run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/brain-sync/run')>()),
  logBrainSyncDrainFailure: mocks.logBrainSyncDrainFailure,
  runBrainSyncDrain: mocks.runBrainSyncDrain,
}))

const workspaceId = '00000000-0000-4000-8000-000000000001'

function drain(deployTarget: AppRequestContext['env']['DEPLOY_TARGET']) {
  const request = new Request(
    `https://garden.test/api/workspaces/${workspaceId}/brain-sync/drain`,
    { method: 'POST' },
  )
  const context: AppRequestContext = {
    env: { DEPLOY_TARGET: deployTarget } as AppRequestContext['env'],
    request,
    db: vi.fn(),
    close: vi.fn(),
    waitUntil: vi.fn(),
    auth: {
      getAuth: vi.fn(),
      getSession: vi.fn(),
      getCachedSession: vi.fn(),
    },
  }
  return invokeRouteHandler(Route, 'POST', {
    context,
    request,
    params: { id: workspaceId },
  })
}

const summary = { batches: 1, claimed: 3, done: 3, retried: 0, skipped: 0 }

describe('POST /api/workspaces/:id/brain-sync/drain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.runBrainPublishDrain.mockResolvedValue(
      Result.ok({ claimed: 0, published: 0 }),
    )
    mocks.requireWorkspaceMember.mockResolvedValue({
      membership: { organizationId: workspaceId, role: 'owner' },
    })
    mocks.runBrainSyncDrain.mockResolvedValue(Result.ok(summary))
  })

  it.each(['staging', 'dev', 'preview', undefined] as const)(
    'does not exist on %s',
    async (target) => {
      const response = await drain(target)
      expect(response.status).toBe(404)
      expect(mocks.requireWorkspaceMember).not.toHaveBeenCalled()
      expect(mocks.runBrainPublishDrain).not.toHaveBeenCalled()
      expect(mocks.runBrainSyncDrain).not.toHaveBeenCalled()
    },
  )

  it('drains only the caller workspace for an owner or admin on eval', async () => {
    for (const role of ['owner', 'admin']) {
      mocks.requireWorkspaceMember.mockResolvedValueOnce({
        membership: { organizationId: workspaceId, role },
      })
      const response = await drain('eval')
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toEqual(summary)
    }
    expect(mocks.runBrainPublishDrain).toHaveBeenCalledWith(
      expect.anything(),
      workspaceId,
    )
    expect(mocks.runBrainSyncDrain).toHaveBeenCalledWith(expect.anything(), {
      workspaceId,
      budgetMs: 0,
    })
  })

  it('refuses a plain member and a non-member', async () => {
    mocks.requireWorkspaceMember.mockResolvedValueOnce({
      membership: { organizationId: workspaceId, role: 'member' },
    })
    expect((await drain('eval')).status).toBe(403)

    mocks.requireWorkspaceMember.mockResolvedValueOnce(
      new Response(null, { status: 403 }),
    )
    expect((await drain('eval')).status).toBe(403)
    expect(mocks.runBrainPublishDrain).not.toHaveBeenCalled()
    expect(mocks.runBrainSyncDrain).not.toHaveBeenCalled()
  })

  it('reports a failed drain with its code', async () => {
    mocks.runBrainSyncDrain.mockResolvedValueOnce(
      Result.err(
        new BrainSyncDrainError({
          errorType: 'HelixError',
          code: '08006',
          message: 'connection failure',
          status: 503,
        }),
      ),
    )
    const response = await drain('eval')
    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toEqual({
      error: 'Brain sync drain failed',
    })
    expect(mocks.logBrainSyncDrainFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: 'HelixError',
        code: '08006',
        status: 503,
      }),
    )
  })
})
