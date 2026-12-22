import { Result } from 'better-result'
import { Effect, Option } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeOAuthCallbackState } from '@executor-js/sdk/core'
import type { AppRequestContext } from '@/lib/server/context'
import { invokeRouteHandler } from '@/test/route-handler'
import { Route, settleOAuthCallback } from './callback'

const startCalendarSync = vi.hoisted(() => vi.fn())

vi.mock('@/lib/server/executor-runtime', () => ({
  executorProgram: (
    _identity: unknown,
    run: (executor: unknown) => Effect.Effect<unknown>,
  ) =>
    run({
      oauth: {
        complete: () =>
          Effect.succeed({
            owner: 'user',
            integration: 'google_calendar',
            name: 'primary',
          }),
      },
    }),
}))
vi.mock('@/lib/server/executor-engine/connection-mirror', () => ({
  mirrorExecutorConnection: () =>
    Effect.succeed(Option.some({ connectorId: undefined, mirroredAt: 1 })),
}))
vi.mock('@/lib/server/meeting-source/schedule', () => ({ startCalendarSync }))
vi.mock('@/lib/server/capability-sync', () => ({ syncCapabilities: vi.fn() }))

const settle = () =>
  Effect.runPromise(
    settleOAuthCallback({
      identity: { tenant: 'workspace', subject: 'member' },
      state: 'state',
      providerError: null,
      providerErrorDescription: null,
      code: 'code',
    }),
  )

describe('Google Calendar OAuth callback', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reports success once the first sync starts', async () => {
    startCalendarSync.mockResolvedValue(Result.ok())
    await expect(settle()).resolves.toEqual({ ok: true })
  })

  it('keeps the connection and warns when the first sync cannot start', async () => {
    startCalendarSync.mockResolvedValue(Result.err(new Error('unavailable')))
    await expect(settle()).resolves.toEqual({
      ok: true,
      warning: expect.stringContaining('first sync could not start'),
    })
  })
})

vi.mock('@/lib/server/control-plane', () => ({
  requireWorkspaceAccess: async () => ({ session: { user: { id: 'member' } } }),
}))

it('returns full-page OAuth to the workspace in the callback state', async () => {
  startCalendarSync.mockResolvedValue(Result.ok())
  const url = new URL('https://garden.test/api/oauth/callback')
  url.searchParams.set(
    'state',
    encodeOAuthCallbackState({ state: 'state', orgSlug: 'workspace-a' }),
  )
  url.searchParams.set('code', 'code')
  const request = new Request(url)
  const response = await invokeRouteHandler(Route, 'GET', {
    request,
    context: { request } as AppRequestContext,
  })
  expect(await response.text()).toContain(
    "window.location.replace('/home?workspace_id=workspace-a')",
  )
})
