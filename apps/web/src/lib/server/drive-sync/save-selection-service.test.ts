import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/server/db'

const replaceDriveSyncFolders = vi.hoisted(() => vi.fn())

vi.mock('@/lib/server/queries/drive-sync', () => ({
  replaceDriveSyncFolders,
}))

const { saveDriveSyncSelection } = await import('./save-selection-service')

const db = {} as Db

describe('saveDriveSyncSelection', () => {
  beforeEach(() => {
    replaceDriveSyncFolders.mockReset()
    replaceDriveSyncFolders.mockResolvedValue(undefined)
  })

  it('stores only My Drive when root is chosen with other folders', async () => {
    const result = await saveDriveSyncSelection(db, {
      workspaceId: 'ws',
      userId: 'user',
      folders: [
        { folderId: 'folder-1', name: 'Plans' },
        { folderId: 'root', name: 'My Drive' },
      ],
    })

    expect(result.isOk()).toBe(true)
    expect(replaceDriveSyncFolders).toHaveBeenCalledWith(db, {
      workspaceId: 'ws',
      userId: 'user',
      folders: [{ folderId: 'root', name: 'My Drive' }],
    })
  })

  it('stores an empty choice so Garden copies nothing', async () => {
    const result = await saveDriveSyncSelection(db, {
      workspaceId: 'ws',
      userId: 'user',
      folders: [],
    })

    expect(result.isOk()).toBe(true)
    if (result.isOk()) expect(result.value.folders).toEqual([])
  })
})
