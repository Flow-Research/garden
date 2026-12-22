import { Effect } from 'effect'
import type { AppRequestContext } from '@/lib/server/context'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './setup'
import { invokeRouteHandler } from '@/test/route-handler'

const mocks = vi.hoisted(() => ({
  resolveDiscordSetupState: vi.fn(),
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

vi.mock('@garden/connectors/discord/install', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@garden/connectors/discord/install')>()
  return {
    ...actual,
    resolveDiscordSetupState: mocks.resolveDiscordSetupState,
  }
})

vi.mock('@/lib/server/workspace-permissions', () => ({
  requireVerifiedWorkspaceActorPermission:
    mocks.requireVerifiedWorkspaceActorPermission,
  workspacePermissions: {
    connectionManage: { connection: ['update'] },
  },
}))

vi.mock('@/lib/server/env', () => ({
  appEnv: { ENVIRONMENT: 'test', BETTER_AUTH_SECRET: 'test-secret' },
}))

describe('Discord setup callback return', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.requireVerifiedWorkspaceActorPermission.mockResolvedValue(null)
    mocks.requireAppRequestContext.mockReturnValue({ db: async () => ({}) })
  })

  it('returns to the workspace named by the signed state', async () => {
    // Setup started in workspace A; another tab may have switched the
    // session to B. The return must reopen A, where the result belongs.
    mocks.resolveDiscordSetupState.mockReturnValue(
      Effect.succeed({ userId: 'user-id', workspaceId: 'workspace-a' }),
    )

    const response = await invokeRouteHandler(Route, 'GET', {
      context: {} as AppRequestContext,
      request: new Request(
        'https://garden.test/api/discord/setup?state=signed-state&error=access_denied',
      ),
      params: {},
    })

    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('location') ?? '')
    expect(location.pathname).toBe('/home')
    expect(location.searchParams.get('connection')).toBe('discord')
    expect(location.searchParams.get('status')).toBe('error')
    expect(location.searchParams.get('workspace_id')).toBe('workspace-a')
  })
})
