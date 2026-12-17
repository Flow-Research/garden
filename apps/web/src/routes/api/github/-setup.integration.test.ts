import { Result } from 'better-result'
import type { AppRequestContext } from '@/lib/server/context'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './setup'
import { invokeRouteHandler } from '@/test/route-handler'

const mocks = vi.hoisted(() => ({
  resolveGitHubSetupState: vi.fn(),
  completeGitHubAppInstallation: vi.fn(),
  recordConnectorCallbackEvent: vi.fn(),
  requireVerifiedWorkspaceActorPermission: vi.fn(),
  requireAppRequestContext: vi.fn(),
}))

vi.mock('@/lib/server/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/server/context')>()
  return {
    ...actual,
    requireAppRequestContext: mocks.requireAppRequestContext,
  }
})

vi.mock('@/lib/server/github-app', () => ({
  resolveGitHubSetupState: mocks.resolveGitHubSetupState,
  completeGitHubAppInstallation: mocks.completeGitHubAppInstallation,
}))

vi.mock('@/lib/server/connector-callback-events', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@/lib/server/connector-callback-events')
    >()
  return {
    ...actual,
    recordConnectorCallbackEvent: mocks.recordConnectorCallbackEvent,
  }
})

vi.mock('@/lib/server/workspace-permissions', () => ({
  requireVerifiedWorkspaceActorPermission:
    mocks.requireVerifiedWorkspaceActorPermission,
  workspacePermissions: {
    connectionManage: { connection: ['update'] },
  },
}))

// Development skips the session check, so the test needs no auth stack.
vi.mock('@/lib/server/env', () => ({
  appEnv: { ENVIRONMENT: 'development', BETTER_AUTH_SECRET: 'test-secret' },
}))

vi.mock('@/lib/server/capability-sync', () => ({ syncCapabilities: vi.fn() }))
vi.mock('@/lib/server/api-logging', () => ({ captureApiFailure: vi.fn() }))
vi.mock('@/lib/posthog-server', () => ({ capturePostHogEvent: vi.fn() }))

describe('GitHub setup callback return', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.requireVerifiedWorkspaceActorPermission.mockResolvedValue(null)
    mocks.requireAppRequestContext.mockReturnValue({ db: async () => ({}) })
    mocks.recordConnectorCallbackEvent.mockResolvedValue(
      Result.ok({ id: 'event-id' }),
    )
    mocks.completeGitHubAppInstallation.mockResolvedValue(
      Result.err({ code: 'installation_failed', message: 'Install failed' }),
    )
  })

  it('returns to the workspace named by the signed state', async () => {
    // Setup started in workspace A. If another tab switched the session to B,
    // the event is still recorded in A, so the return must reopen A or the
    // callback notice cannot find it.
    mocks.resolveGitHubSetupState.mockResolvedValue(
      Result.ok({
        userId: 'user-id',
        workspaceId: 'workspace-a',
        flowId: 'flow-id',
      }),
    )

    const response = await invokeRouteHandler(Route, 'GET', {
      context: {} as AppRequestContext,
      request: new Request(
        'https://garden.test/api/github/setup?installation_id=9&state=signed-state',
      ),
      params: {},
    })

    expect(response.status).toBe(302)
    expect(mocks.recordConnectorCallbackEvent).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'workspace-a' }),
    )
    const location = new URL(response.headers.get('location') ?? '')
    expect(location.pathname).toBe('/connectors')
    expect(location.searchParams.get('workspace_id')).toBe('workspace-a')
    expect(location.searchParams.get('connector_flow')).toBe('flow-id')
    expect(location.searchParams.get('connector_id')).toBe('github')
  })
})
