// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Effect } from 'effect'
import { Result } from 'better-result'
import { CapabilitySyncError } from '@/lib/server/capability-sync'
import { finishGitHubSetupCallback } from './setup-service'

const mocks = vi.hoisted(() => ({
  completeGitHubAppInstallation: vi.fn(),
  updateGithubInstallationStatus: vi.fn(),
  recordConnectorCallbackEvent: vi.fn(),
  syncCapabilities: vi.fn(),
  captureApiFailure: vi.fn(),
}))

vi.mock('@/lib/server/github-app', () => ({
  completeGitHubAppInstallation: mocks.completeGitHubAppInstallation,
}))

vi.mock('@/lib/server/queries/connections', () => ({
  updateGithubInstallationStatus: mocks.updateGithubInstallationStatus,
}))

vi.mock('@/lib/server/connector-callback-events', () => {
  class ConnectorCallbackDatabaseError extends Error {
    readonly _tag = 'ConnectorCallbackDatabaseError'
    constructor(
      readonly fields: {
        operation: string
        message: string
        cause: unknown
      },
    ) {
      super(fields.message)
    }
  }
  return {
    ConnectorCallbackDatabaseError,
    recordConnectorCallbackEvent: mocks.recordConnectorCallbackEvent,
  }
})

vi.mock('@/lib/server/capability-sync', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/server/capability-sync')>()
  return {
    ...actual,
    syncCapabilities: mocks.syncCapabilities,
  }
})

vi.mock('@/lib/server/api-logging', () => ({
  captureApiFailure: mocks.captureApiFailure,
}))

const env = {
  BETTER_AUTH_SECRET: 'secret',
  GITHUB_CLIENT_ID: 'client',
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY: 'key',
}

describe('finishGitHubSetupCallback', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.recordConnectorCallbackEvent.mockImplementation(async (args) =>
      Result.ok({
        id: 'event-1',
        connectorId: 'github',
        status: args.status,
        stage: args.stage,
      }),
    )
  })

  it('records success when install and capability sync succeed', async () => {
    mocks.completeGitHubAppInstallation.mockResolvedValue(
      Result.ok({ accountLogin: 'acme' }),
    )
    mocks.syncCapabilities.mockReturnValue(Effect.void)

    const result = await finishGitHubSetupCallback({
      db: {} as never,
      env,
      userId: 'user-1',
      workspaceId: 'ws-1',
      flowId: 'flow-1',
      installationId: '99',
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value.outcome).toEqual({
      status: 'success',
      stage: 'connected',
      message: 'GitHub connected.',
      accountLogin: 'acme',
    })
    expect(mocks.updateGithubInstallationStatus).not.toHaveBeenCalled()
  })

  it('records a product error outcome when install fails', async () => {
    mocks.completeGitHubAppInstallation.mockResolvedValue(
      Result.err({
        code: 'github_installation_invalid',
        message: 'bad install',
      }),
    )

    const result = await finishGitHubSetupCallback({
      db: {} as never,
      env,
      userId: 'user-1',
      workspaceId: 'ws-1',
      installationId: '99',
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value.outcome).toEqual({
      status: 'error',
      stage: 'github_installation_invalid',
      message: 'bad install',
      errorCode: 'github_installation_invalid',
    })
    expect(mocks.captureApiFailure).toHaveBeenCalled()
  })

  it('marks the install degraded when capability sync fails', async () => {
    mocks.completeGitHubAppInstallation.mockResolvedValue(
      Result.ok({ accountLogin: 'acme' }),
    )
    mocks.syncCapabilities.mockReturnValue(
      Effect.fail(
        new CapabilitySyncError({
          code: 'tool_list_failed',
          message: 'tools down',
        }),
      ),
    )
    mocks.updateGithubInstallationStatus.mockResolvedValue(undefined)

    const result = await finishGitHubSetupCallback({
      db: {} as never,
      env,
      userId: 'user-1',
      workspaceId: 'ws-1',
      flowId: 'flow-1',
      installationId: '99',
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value.outcome.status).toBe('degraded')
    expect(result.value.outcome.errorCode).toBe('tool_list_failed')
    expect(mocks.updateGithubInstallationStatus).toHaveBeenCalledWith(
      {},
      { workspaceId: 'ws-1', status: 'degraded' },
    )
    expect(mocks.recordConnectorCallbackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        flowId: 'flow-1',
        status: 'degraded',
        errorCode: 'tool_list_failed',
      }),
    )
  })
})
