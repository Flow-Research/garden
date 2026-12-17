import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/server/db'

const runExecutor = vi.hoisted(() => vi.fn())
const withConnectorOwnerLock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/server/executor-runtime', () => ({
  runExecutor,
}))
vi.mock('@/lib/server/connector-sync/queries', () => ({
  withConnectorOwnerLock,
}))

const { saveDriveSyncSelection } = await import('./save-selection-service')

function selectDb(where: () => Promise<unknown[]>) {
  return {
    select: () => ({
      from: () => ({
        where,
      }),
    }),
    delete: () => ({
      where: async () => undefined,
    }),
    insert: () => ({
      values: async () => undefined,
    }),
  }
}

describe('saveDriveSyncSelection', () => {
  beforeEach(() => {
    withConnectorOwnerLock.mockReset()
    withConnectorOwnerLock.mockImplementation(
      async (
        _db: unknown,
        _owner: unknown,
        run: (tx: unknown) => Promise<unknown>,
      ) => run(selectDb(async () => [])),
    )
    runExecutor.mockReset()
    runExecutor.mockImplementation(async (_identity, run) => run({}))
  })

  it('stores only My Drive when root is chosen with other folders', async () => {
    runExecutor.mockResolvedValue({
      kind: 'confirmed',
      folderIds: ['root'],
    })
    const result = await saveDriveSyncSelection(
      selectDb(async () => []) as Db,
      {
        workspaceId: 'ws',
        userId: 'user',
        folders: [
          { folderId: 'folder-1', name: 'Plans' },
          { folderId: 'root', name: 'My Drive' },
        ],
      },
    )

    expect(result.isOk()).toBe(true)
    if (result.isOk()) {
      expect(result.value.folders).toEqual([
        { folderId: 'root', name: 'My Drive' },
      ])
    }
    expect(withConnectorOwnerLock).toHaveBeenCalledOnce()
  })

  it('stores an empty choice so Garden copies nothing', async () => {
    const result = await saveDriveSyncSelection(
      selectDb(async () => []) as Db,
      {
        workspaceId: 'ws',
        userId: 'user',
        folders: [],
      },
    )

    expect(result.isOk()).toBe(true)
    if (result.isOk()) expect(result.value.folders).toEqual([])
    expect(runExecutor).not.toHaveBeenCalled()
    expect(withConnectorOwnerLock).toHaveBeenCalledOnce()
  })

  it('rejects a folder that is not under My Drive', async () => {
    runExecutor.mockResolvedValue({
      kind: 'confirmed',
      folderIds: [],
    })
    const result = await saveDriveSyncSelection(
      selectDb(async () => []) as Db,
      {
        workspaceId: 'ws',
        userId: 'user',
        folders: [{ folderId: 'shared-1', name: 'Shared' }],
      },
    )

    expect(result.isErr() && result.error.status).toBe(400)
    expect(withConnectorOwnerLock).not.toHaveBeenCalled()
  })

  it('rejects a save when disconnect cleared the choice during confirm', async () => {
    runExecutor.mockResolvedValue({
      kind: 'confirmed',
      folderIds: ['folder-1'],
    })
    let reads = 0
    const where = async () => {
      reads += 1
      // Epoch before confirm: empty run row, then one saved folder.
      if (reads === 1) return []
      if (reads === 2) return [{ folderId: 'folder-1' }]
      // Under the owner lock after disconnect: tombstone run, empty choice.
      if (reads === 3) return [{ runId: 'disconnect:abc' }]
      return []
    }
    withConnectorOwnerLock.mockImplementation(
      async (
        _db: unknown,
        _owner: unknown,
        run: (tx: unknown) => Promise<unknown>,
      ) => run(selectDb(where)),
    )

    const result = await saveDriveSyncSelection(selectDb(where) as Db, {
      workspaceId: 'ws',
      userId: 'user',
      folders: [{ folderId: 'folder-1', name: 'Plans' }],
    })

    expect(result.isErr() && result.error.status).toBe(409)
    expect(result.isErr() && result.error.message).toContain('changed')
  })

  it('rejects a stale empty save after disconnect leaves a run tombstone', async () => {
    let reads = 0
    const where = async () => {
      reads += 1
      // Epoch before confirm: never synced, empty choice.
      if (reads <= 2) return []
      // Under the lock: disconnect tombstone still present, choice still empty.
      if (reads === 3) return [{ runId: 'disconnect:abc' }]
      return []
    }
    withConnectorOwnerLock.mockImplementation(
      async (
        _db: unknown,
        _owner: unknown,
        run: (tx: unknown) => Promise<unknown>,
      ) => run(selectDb(where)),
    )

    const result = await saveDriveSyncSelection(selectDb(where) as Db, {
      workspaceId: 'ws',
      userId: 'user',
      folders: [],
    })

    expect(result.isErr() && result.error.status).toBe(409)
    expect(result.isErr() && result.error.message).toContain('changed')
  })

  it('allows a fresh save that already sees the disconnect tombstone', async () => {
    let reads = 0
    const where = async () => {
      reads += 1
      // Odd reads are run rows; even reads are choice rows.
      if (reads % 2 === 1) return [{ runId: 'disconnect:abc' }]
      return []
    }
    withConnectorOwnerLock.mockImplementation(
      async (
        _db: unknown,
        _owner: unknown,
        run: (tx: unknown) => Promise<unknown>,
      ) => run(selectDb(where)),
    )

    const result = await saveDriveSyncSelection(selectDb(where) as Db, {
      workspaceId: 'ws',
      userId: 'user',
      folders: [],
    })

    expect(result.isOk()).toBe(true)
  })
})
