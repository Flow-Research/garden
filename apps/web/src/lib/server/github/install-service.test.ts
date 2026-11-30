// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Result } from 'better-result'
import { planGitHubAppInstall } from './install-service'

const mocks = vi.hoisted(() => ({
  getConnectedGitHubInstallation: vi.fn(),
  setGitHubInstallationStatusById: vi.fn(),
  getGitHubAppInstallation: vi.fn(),
  recordConnectorCallbackEvent: vi.fn(),
  createGitHubSetupState: vi.fn(),
  buildGitHubAppInstallUrl: vi.fn(),
  resolveGitHubAppSlug: vi.fn(),
  normalizeGitHubAppEnv: vi.fn((env: unknown) => env),
}))

vi.mock('@/lib/server/queries/github', () => ({
  getConnectedGitHubInstallation: mocks.getConnectedGitHubInstallation,
  setGitHubInstallationStatusById: mocks.setGitHubInstallationStatusById,
}))

vi.mock('@garden/connectors/github-app', () => ({
  getGitHubAppInstallation: mocks.getGitHubAppInstallation,
}))

vi.mock('@/lib/server/connector-callback-events', () => ({
  recordConnectorCallbackEvent: mocks.recordConnectorCallbackEvent,
}))

vi.mock('@/lib/server/github-app', () => ({
  createGitHubSetupState: mocks.createGitHubSetupState,
  buildGitHubAppInstallUrl: mocks.buildGitHubAppInstallUrl,
  resolveGitHubAppSlug: mocks.resolveGitHubAppSlug,
  normalizeGitHubAppEnv: mocks.normalizeGitHubAppEnv,
}))

vi.mock('@/lib/server/api-logging', () => ({
  captureApiFailure: vi.fn(),
}))

const env = {
  BETTER_AUTH_SECRET: 'secret',
  GITHUB_CLIENT_ID: 'client',
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY: 'key',
  GITHUB_APP_SLUG: 'garden-ai-dev',
}

describe('planGitHubAppInstall', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveGitHubAppSlug.mockReturnValue('garden-ai-dev')
    mocks.createGitHubSetupState.mockResolvedValue('state-token')
    mocks.buildGitHubAppInstallUrl.mockReturnValue(
      'https://github.com/apps/garden-ai-dev/installations/new?state=state-token',
    )
  })

  it('redirects to GitHub when no connected installation exists', async () => {
    mocks.getConnectedGitHubInstallation.mockResolvedValue(null)

    const result = await planGitHubAppInstall({
      db: {} as never,
      env,
      userId: 'user-1',
      workspaceId: 'ws-1',
      flowId: 'flow-1',
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value).toEqual({
      kind: 'redirect_to_github',
      location:
        'https://github.com/apps/garden-ai-dev/installations/new?state=state-token',
    })
    expect(mocks.getGitHubAppInstallation).not.toHaveBeenCalled()
  })

  it('returns already_connected when GitHub verifies the install', async () => {
    mocks.getConnectedGitHubInstallation.mockResolvedValue({
      id: 'row-1',
      installationId: '123',
    })
    mocks.getGitHubAppInstallation.mockResolvedValue(Result.ok({ id: 123 }))
    mocks.recordConnectorCallbackEvent.mockResolvedValue(
      Result.ok({ id: 'event-1' }),
    )

    const result = await planGitHubAppInstall({
      db: {} as never,
      env,
      userId: 'user-1',
      workspaceId: 'ws-1',
      flowId: 'flow-1',
    })

    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value).toEqual({
      kind: 'already_connected',
      flowId: 'flow-1',
    })
    expect(mocks.recordConnectorCallbackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'already_connected',
        status: 'success',
      }),
    )
  })

  it('returns 502 when verification fails for a non-404 reason', async () => {
    mocks.getConnectedGitHubInstallation.mockResolvedValue({
      id: 'row-1',
      installationId: '123',
    })
    mocks.getGitHubAppInstallation.mockResolvedValue(
      Result.err({ status: 500, message: 'boom' }),
    )

    const result = await planGitHubAppInstall({
      db: {} as never,
      env,
      userId: 'user-1',
      workspaceId: 'ws-1',
      flowId: null,
    })

    expect(result.isErr()).toBe(true)
    if (!result.isErr()) return
    expect(result.error._tag).toBe('GitHubInstallVerifyError')
    if (result.error._tag !== 'GitHubInstallVerifyError') return
    expect(result.error.status).toBe(502)
    expect(mocks.setGitHubInstallationStatusById).not.toHaveBeenCalled()
  })

  it('marks the row degraded and redirects when GitHub returns 404', async () => {
    mocks.getConnectedGitHubInstallation.mockResolvedValue({
      id: 'row-1',
      installationId: '123',
    })
    mocks.getGitHubAppInstallation.mockResolvedValue(
      Result.err({ status: 404, message: 'gone' }),
    )
    mocks.setGitHubInstallationStatusById.mockResolvedValue(undefined)

    const result = await planGitHubAppInstall({
      db: {} as never,
      env,
      userId: 'user-1',
      workspaceId: 'ws-1',
      flowId: null,
    })

    expect(mocks.setGitHubInstallationStatusById).toHaveBeenCalledWith(
      {},
      { installationRowId: 'row-1', status: 'degraded' },
    )
    expect(result.isOk()).toBe(true)
    if (!result.isOk()) return
    expect(result.value.kind).toBe('redirect_to_github')
  })
})
