import { Result } from 'better-result'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/server/db'
import { ConnectorSyncError } from './errors'
import type { ConnectorSyncAdapter } from './types'

const queries = vi.hoisted(() => ({
  CONNECTOR_SYNC_PENDING_VERSION: 'pending',
  claimConnectorRun: vi.fn(),
  listConnectorChoices: vi.fn(),
  listConnectorItems: vi.fn(),
  upsertConnectorItem: vi.fn(),
  deleteConnectorItem: vi.fn(),
  finishConnectorRun: vi.fn(),
  withConnectorOwnerLock: vi.fn(
    async (
      db: unknown,
      _owner: unknown,
      run: (tx: unknown) => Promise<unknown>,
    ) => run(db),
  ),
  connectorRunIsCurrent: vi.fn(async () => true),
}))

vi.mock('./queries', () => queries)

const { runConnectorSync } = await import('./run')

const db = {} as Db
const owner = {
  workspaceId: 'ws',
  userId: 'member',
  connector: 'google_drive',
}

function adapter(
  items: { itemId: string; version: string }[],
  reads: Record<
    string,
    | { kind: 'skip' }
    | { kind: 'document'; label: string; body: string; version: string }
  >,
): ConnectorSyncAdapter {
  return {
    connector: owner.connector,
    listItems: async () => Result.ok(items),
    readItem: async ({ itemId }) =>
      Result.ok(reads[itemId] ?? { kind: 'skip' as const }),
    retainsItem: async () => Result.ok('drop' as const),
  }
}

describe('runConnectorSync', () => {
  const writeDocument = vi.fn()
  const deleteDocument = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    queries.claimConnectorRun.mockResolvedValue('claimed')
    queries.finishConnectorRun.mockResolvedValue(undefined)
    queries.upsertConnectorItem.mockResolvedValue(undefined)
    queries.deleteConnectorItem.mockResolvedValue(undefined)
    writeDocument.mockResolvedValue(Result.ok('c6:google_drive:member:doc-1'))
    deleteDocument.mockResolvedValue(Result.ok())
  })

  it('writes nothing when the choice is empty', async () => {
    queries.listConnectorChoices.mockResolvedValue([])
    queries.listConnectorItems.mockResolvedValue([])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: adapter([], {}),
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({ kind: 'empty' })
    expect(writeDocument).not.toHaveBeenCalled()
  })

  it('skips an unchanged item and copies a new one', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
    ])
    queries.listConnectorItems.mockResolvedValue([
      {
        itemId: 'doc-1',
        version: 'v1',
        brainKey: 'c6:google_drive:member:doc-1',
      },
    ])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: adapter(
        [
          { itemId: 'doc-1', version: 'v1' },
          { itemId: 'doc-2', version: 'v2' },
        ],
        {
          'doc-2': {
            kind: 'document',
            label: 'Notes',
            body: 'Hello',
            version: 'v2',
          },
        },
      ),
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({
      kind: 'synced',
      copied: 1,
      skipped: 1,
      deleted: 0,
      failed: 0,
    })
    expect(writeDocument).toHaveBeenCalledOnce()
    expect(writeDocument).toHaveBeenCalledWith({
      itemId: 'doc-2',
      label: 'Notes',
      body: 'Hello',
    })
    expect(queries.finishConnectorRun).toHaveBeenCalledWith(
      db,
      owner,
      'run-1',
      'idle',
      null,
      { copied: 1, skipped: 1, deleted: 0, failed: 0 },
    )
    expect(
      queries.upsertConnectorItem.mock.calls.map((call) => call[2]),
    ).toEqual([
      {
        itemId: 'doc-2',
        version: 'pending',
        brainKey: 'c6:google_drive:member:doc-2',
      },
      {
        itemId: 'doc-2',
        version: 'v2',
        brainKey: 'c6:google_drive:member:doc-2',
      },
    ])
  })

  it('records a pending copy before writing Brain', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
    ])
    queries.listConnectorItems.mockResolvedValue([])
    const order: string[] = []
    queries.upsertConnectorItem.mockImplementation(
      async (_tx, _owner, item: { version: string }) => {
        order.push(item.version)
      },
    )
    writeDocument.mockImplementation(async () => {
      order.push('brain')
      return Result.ok('c6:google_drive:member:doc-1')
    })

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: adapter([{ itemId: 'doc-1', version: 'v1' }], {
        'doc-1': {
          kind: 'document',
          label: 'Notes',
          body: 'Hello',
          version: 'v1',
        },
      }),
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toMatchObject({
      kind: 'synced',
      copied: 1,
    })
    expect(order).toEqual(['pending', 'brain', 'v1'])
  })

  it('deletes copies that left the chosen sources', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
    ])
    queries.listConnectorItems.mockResolvedValue([
      {
        itemId: 'doc-gone',
        version: 'v1',
        brainKey: 'c6:google_drive:member:doc-gone',
      },
    ])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: adapter([], {}),
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toMatchObject({
      kind: 'synced',
      deleted: 1,
    })
    expect(deleteDocument).toHaveBeenCalledWith(
      'c6:google_drive:member:doc-gone',
    )
  })

  it('deletes earlier copies when the choice becomes empty', async () => {
    queries.listConnectorChoices.mockResolvedValue([])
    queries.listConnectorItems.mockResolvedValue([
      {
        itemId: 'doc-1',
        version: 'v1',
        brainKey: 'c6:google_drive:member:doc-1',
      },
    ])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: adapter([], {}),
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({ kind: 'empty' })
    expect(deleteDocument).toHaveBeenCalledWith('c6:google_drive:member:doc-1')
    expect(writeDocument).not.toHaveBeenCalled()
  })

  it('keeps deleting other copies after one Brain delete fails', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
    ])
    queries.listConnectorItems.mockResolvedValue([
      {
        itemId: 'doc-bad',
        version: 'v1',
        brainKey: 'c6:google_drive:member:doc-bad',
      },
      {
        itemId: 'doc-gone',
        version: 'v1',
        brainKey: 'c6:google_drive:member:doc-gone',
      },
    ])
    deleteDocument.mockImplementation(async (brainKey: string) =>
      brainKey.endsWith('doc-bad')
        ? Result.err(
            new ConnectorSyncError({
              message: 'Brain delete failed.',
              code: 'brain',
            }),
          )
        : Result.ok(),
    )

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: adapter([], {}),
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({
      kind: 'synced',
      copied: 0,
      skipped: 0,
      deleted: 1,
      failed: 1,
    })
    expect(deleteDocument).toHaveBeenCalledTimes(2)
    expect(queries.deleteConnectorItem).toHaveBeenCalledWith(
      db,
      owner,
      'doc-gone',
    )
    expect(queries.finishConnectorRun).toHaveBeenCalledWith(
      db,
      owner,
      'run-1',
      'failed',
      'item_failed',
      { copied: 0, skipped: 0, deleted: 1, failed: 1 },
    )
  })

  it('stops when Drive needs a new personal connection', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
    ])
    queries.listConnectorItems.mockResolvedValue([])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: {
        connector: owner.connector,
        listItems: async () => Result.ok([{ itemId: 'doc-1', version: 'v1' }]),
        readItem: async () => Result.ok({ kind: 'unavailable' as const }),
        retainsItem: async () => Result.ok('drop' as const),
      },
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({ kind: 'needs_reconnect' })
    expect(writeDocument).not.toHaveBeenCalled()
    expect(queries.finishConnectorRun).toHaveBeenCalledWith(
      db,
      owner,
      'run-1',
      'needs_reconnect',
      'needs_reconnect',
      { copied: 0, skipped: 0, deleted: 0, failed: 0 },
    )
  })

  it('counts a source that changed during the read and keeps going', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
    ])
    queries.listConnectorItems.mockResolvedValue([])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: {
        connector: owner.connector,
        listItems: async () =>
          Result.ok([
            { itemId: 'doc-1', version: 'v1' },
            { itemId: 'doc-2', version: 'v2' },
          ]),
        readItem: async ({ itemId }) =>
          itemId === 'doc-1'
            ? Result.ok({ kind: 'changed' as const })
            : Result.ok({
                kind: 'document' as const,
                label: 'Notes',
                body: 'Hello',
                version: 'v2',
              }),
        retainsItem: async () => Result.ok('drop' as const),
      },
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({
      kind: 'synced',
      copied: 1,
      skipped: 0,
      deleted: 0,
      failed: 1,
    })
    expect(writeDocument).toHaveBeenCalledOnce()
  })

  it('stops when the claim loses to a newer run', async () => {
    queries.claimConnectorRun.mockResolvedValue('superseded')

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: adapter([], {}),
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({ kind: 'superseded' })
    expect(queries.listConnectorChoices).not.toHaveBeenCalled()
  })

  it('runs a second connector through the same core', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'INBOX', name: 'Inbox' },
    ])
    queries.listConnectorItems.mockResolvedValue([])
    const gmailOwner = { ...owner, connector: 'gmail' }

    const result = await runConnectorSync({
      db,
      owner: gmailOwner,
      runId: 'run-2',
      startedAt: 1,
      adapter: {
        connector: 'gmail',
        listItems: async () =>
          Result.ok([{ itemId: 'thread-1', version: 'h1' }]),
        readItem: async () =>
          Result.ok({
            kind: 'document' as const,
            label: 'Hello',
            body: 'Body',
            version: 'h1',
          }),
        retainsItem: async () => Result.ok('drop' as const),
      },
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toMatchObject({
      kind: 'synced',
      copied: 1,
    })
    expect(writeDocument).toHaveBeenCalledWith({
      itemId: 'thread-1',
      label: 'Hello',
      body: 'Body',
    })
  })

  it('keeps copying after one file fails', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
    ])
    queries.listConnectorItems.mockResolvedValue([])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: {
        connector: owner.connector,
        listItems: async () =>
          Result.ok([
            { itemId: 'bad-1', version: 'v1' },
            { itemId: 'doc-2', version: 'v2' },
          ]),
        readItem: async ({ itemId }) =>
          itemId === 'bad-1'
            ? Result.ok({ kind: 'failed' as const })
            : Result.ok({
                kind: 'document' as const,
                label: 'Notes',
                body: 'Hello',
                version: 'v2',
              }),
        retainsItem: async () => Result.ok('drop' as const),
      },
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toEqual({
      kind: 'synced',
      copied: 1,
      skipped: 0,
      deleted: 0,
      failed: 1,
    })
    expect(writeDocument).toHaveBeenCalledOnce()
    expect(queries.finishConnectorRun).toHaveBeenCalledWith(
      db,
      owner,
      'run-1',
      'failed',
      'item_failed',
      { copied: 1, skipped: 0, deleted: 0, failed: 1 },
    )
  })

  it('keeps a copy that moved between chosen folders', async () => {
    queries.listConnectorChoices.mockResolvedValue([
      { sourceId: 'folder-1', name: 'Plans' },
      { sourceId: 'folder-2', name: 'Notes' },
    ])
    queries.listConnectorItems.mockResolvedValue([
      {
        itemId: 'doc-moved',
        version: 'v1',
        brainKey: 'c6:google_drive:member:doc-moved',
      },
    ])

    const result = await runConnectorSync({
      db,
      owner,
      runId: 'run-1',
      startedAt: 1,
      adapter: {
        ...adapter([], {}),
        retainsItem: async () => Result.ok('keep' as const),
      },
      brain: { writeDocument, deleteDocument },
    })

    expect(result.isOk() && result.value).toMatchObject({
      kind: 'synced',
      deleted: 0,
    })
    expect(deleteDocument).not.toHaveBeenCalled()
  })
})
