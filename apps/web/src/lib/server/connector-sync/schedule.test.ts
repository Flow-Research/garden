import { Result } from 'better-result'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppEnv } from '@/lib/server/env'

const listConnectorSyncOwners = vi.hoisted(() => vi.fn())
const connectorSyncOwnerIsMember = vi.hoisted(() => vi.fn())
const disconnectConnectorSync = vi.hoisted(() => vi.fn())
const createRuntimeDbClient = vi.hoisted(() => vi.fn())

vi.mock('./queries', () => ({
  listConnectorSyncOwners,
  connectorSyncOwnerIsMember,
}))

vi.mock('./disconnect', () => ({
  disconnectConnectorSync,
}))

vi.mock('@garden/db/runtime', () => ({
  createRuntimeDbClient,
}))

const { scheduleConnectorSyncs } = await import('./schedule')

const member = {
  workspaceId: 'ws',
  userId: 'member',
  connector: 'google_drive',
  runId: 'run-live',
  status: 'syncing' as const,
}

function envWithWorkflow(status: string) {
  return {
    HYPERDRIVE: {} as AppEnv['HYPERDRIVE'],
    HELIX_URL: 'https://helix.example',
    HELIX_API_KEY: 'key',
    AI: {} as AppEnv['AI'],
    BRAIN_FILES: {} as AppEnv['BRAIN_FILES'],
    CONNECTOR_SYNC_WORKFLOW: {
      get: vi.fn(async () => ({
        status: async () => ({ status }),
      })),
      create: vi.fn(async () => undefined),
    },
  }
}

describe('scheduleConnectorSyncs', () => {
  beforeEach(() => {
    listConnectorSyncOwners.mockReset()
    connectorSyncOwnerIsMember.mockReset().mockResolvedValue(true)
    disconnectConnectorSync.mockReset().mockResolvedValue(Result.ok())
    createRuntimeDbClient.mockReset().mockResolvedValue({
      db: {},
      close: async () => undefined,
    })
  })

  it('skips a member whose connector sync is still running', async () => {
    listConnectorSyncOwners.mockResolvedValue([member])
    const env = envWithWorkflow('running')

    await scheduleConnectorSyncs(env, 1_000)

    expect(env.CONNECTOR_SYNC_WORKFLOW.create).not.toHaveBeenCalled()
    expect(disconnectConnectorSync).not.toHaveBeenCalled()
  })

  it('starts a new hourly run when the last sync is idle', async () => {
    listConnectorSyncOwners.mockResolvedValue([
      { ...member, runId: 'run-old', status: 'idle' },
    ])
    const env = envWithWorkflow('complete')

    await scheduleConnectorSyncs(env, 1_000)

    expect(env.CONNECTOR_SYNC_WORKFLOW.create).toHaveBeenCalledOnce()
  })

  it('clears leftover copies when the person is no longer a member', async () => {
    listConnectorSyncOwners.mockResolvedValue([member])
    connectorSyncOwnerIsMember.mockResolvedValue(false)
    const env = envWithWorkflow('complete')

    await scheduleConnectorSyncs(env, 1_000)

    expect(disconnectConnectorSync).toHaveBeenCalledWith(
      env,
      {},
      {
        workspaceId: 'ws',
        userId: 'member',
        connector: 'google_drive',
      },
    )
    expect(env.CONNECTOR_SYNC_WORKFLOW.create).not.toHaveBeenCalled()
  })
})
