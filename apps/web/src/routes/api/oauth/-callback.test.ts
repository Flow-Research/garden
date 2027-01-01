import { Result } from 'better-result'
import { Effect, Option } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { settleOAuthCallback } from './callback'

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
vi.mock('@/lib/server/connector-sync/schedule', () => ({
  startConnectorSync: vi.fn(async () => Result.ok()),
}))
vi.mock('@/lib/server/connector-sync/drive-adapter', () => ({
  GOOGLE_DRIVE_CONNECTOR: 'google_drive',
}))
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
