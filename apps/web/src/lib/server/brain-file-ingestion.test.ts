import { Result } from 'better-result'
import { DateTime, Effect, Layer } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ItemId,
  Kind,
  WorkspaceId,
  type BrainItem,
  type NewBrainItem,
} from '@garden/brain/domain'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import { HelixError } from '@garden/brain/errors'
import type { AppEnv } from '@/lib/server/env'
import { makeBrainAuditClientLayer } from './brain-audit-runtime'
import {
  BrainFileIngestion,
  makeBrainFileIngestionLayer,
} from './brain-file-ingestion'

const mockEnsureAgentRow = vi.hoisted(() => vi.fn())
const mockGetAgentByName = vi.hoisted(() => vi.fn())
const mockGetDb = vi.hoisted(() => vi.fn())
const mockLogError = vi.hoisted(() => vi.fn())
const mockStartBrainAudit = vi.hoisted(() => vi.fn())
const mockUpdateIndexStatus = vi.hoisted(() => vi.fn())

vi.mock('agents', () => ({ getAgentByName: mockGetAgentByName }))

vi.mock('@garden/agent-runtime', () => ({
  buildContentDisposition: () => 'inline',
  normalizeDownloadFilename: (name: string) => name,
}))

vi.mock('@/lib/server/chat-agents', () => ({
  ensureAgentRow: mockEnsureAgentRow,
}))

vi.mock('@/lib/server/db', () => ({ getDb: mockGetDb }))

vi.mock('@garden/observability/logger', () => ({
  createGardenLogger: () => ({ error: mockLogError }),
  errorFields: (cause: unknown) => ({
    message: cause instanceof Error ? cause.message : String(cause),
  }),
}))

const indexedItem = {
  id: ItemId.make('item-42'),
  tenantId: WorkspaceId.make('workspace-1'),
  kind: Kind.make('file'),
  label: 'atlas.txt',
  indexed: true,
  origin: {
    actor: { _tag: 'Human' as const, userId: 'user-1' },
    at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
  },
  body: 'Alice at Acme leads Project Atlas.',
} as BrainItem

const agentDo = {} as AppEnv['AgentDO']
const hyperdrive = {} as AppEnv['HYPERDRIVE']
const brainFiles = {} as AppEnv['BRAIN_FILES']

const unused = () => Effect.die('unused Brain operation')

const makeTestBrain = (overrides: Partial<BrainShape> = {}) =>
  Brain.of({
    ensureIndexes: () => Effect.void,
    index: () => Effect.die('unused index'),
    addItem: unused,
    addText: unused,
    replaceFileContent: () => Effect.die('unused replaceFileContent'),
    updateItemMetadata: unused,
    updateIndexStatus: (input) =>
      Effect.sync(() => {
        mockUpdateIndexStatus(input)
        return indexedItem
      }),
    deleteFile: unused,
    readMeetingByCanonicalKey: () =>
      Effect.die('unused readMeetingByCanonicalKey'),
    readMeetingNotesByCanonicalKey: unused,
    deleteMeeting: unused,
    deleteItemByKey: unused,
    deleteMeetingNotes: unused,
    read: unused,
    search: unused,
    linkSections: unused,
    sectionsOf: unused,
    observeMention: unused,
    unlinkItems: unused,
    linkItems: unused,
    neighborhood: unused,
    readFileItem: unused,
    readFile: unused,
    listFiles: unused,
    ...overrides,
  } satisfies BrainShape)

const makeIngestionLayer = (
  brain: BrainShape,
  env: Pick<AppEnv, 'BRAIN_FILES' | 'HYPERDRIVE'> = {
    BRAIN_FILES: brainFiles,
    HYPERDRIVE: hyperdrive,
  },
) =>
  makeBrainFileIngestionLayer(env).pipe(
    Layer.provide(
      Layer.merge(
        Layer.succeed(Brain, brain),
        makeBrainAuditClientLayer(agentDo),
      ),
    ),
  )

/** Runs the production service layer with only Brain indexing replaced. */
const runDeferredBrainIndexAndAudit = (
  indexEffect: Effect.Effect<BrainItem, HelixError>,
) => {
  const live = makeIngestionLayer(makeTestBrain({ index: () => indexEffect }))
  return Effect.runPromise(
    Effect.flatMap(BrainFileIngestion, (ingestion) =>
      ingestion.indexAndAudit({
        itemId: 'item-42',
        ownerUserId: 'user-1',
        workspaceId: 'workspace-1',
      }),
    ).pipe(Effect.provide(live)),
  )
}

describe('deferred brain indexing audit trigger', () => {
  beforeEach(() => {
    mockEnsureAgentRow.mockReset().mockResolvedValue(
      Result.ok({
        id: 'agent-1',
        hostName: 'agent-host-1',
      }),
    )
    mockGetAgentByName.mockReset().mockResolvedValue({
      startBrainAudit: mockStartBrainAudit,
    })
    mockGetDb.mockReset().mockResolvedValue({ id: 'db' })
    mockLogError.mockReset()
    mockUpdateIndexStatus.mockReset()
    mockStartBrainAudit
      .mockReset()
      .mockResolvedValue({ ok: true, status: 'completed' })
  })

  it('sets document type when it creates an uploaded file item', async () => {
    let addItemInput: NewBrainItem | undefined
    const brain = makeTestBrain({
      addItem: (input) =>
        Effect.sync(() => {
          addItemInput = input
          return {
            ...indexedItem,
            ...input,
            id: ItemId.make('uploaded-item'),
            indexed: false,
          }
        }),
    })
    const uploadBucket = {
      ...brainFiles,
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    }
    const staged = await Effect.runPromise(
      Effect.flatMap(BrainFileIngestion, (ingestion) =>
        ingestion.stage({
          file: new File(['Garden file text'], 'garden.txt', {
            type: 'text/plain',
          }),
          itemId: 'uploaded-item',
          ownerUserId: 'user-1',
          r2Key: 'brain/workspaces/workspace-1/uploaded-item/garden.txt',
          workspaceId: 'workspace-1',
        }),
      ).pipe(
        Effect.provide(
          makeIngestionLayer(brain, {
            BRAIN_FILES: uploadBucket,
            HYPERDRIVE: hyperdrive,
          }),
        ),
      ),
    )

    expect(addItemInput).toMatchObject({
      kind: Kind.make('file'),
      type: 'document',
    })
    expect(staged.type).toBe('document')
    expect(uploadBucket.put).toHaveBeenCalledTimes(1)
  })

  it('calls the workspace AgentDO only after indexing succeeds', async () => {
    await runDeferredBrainIndexAndAudit(Effect.succeed(indexedItem))

    expect(mockEnsureAgentRow).toHaveBeenCalledWith({
      db: { id: 'db' },
      ownerUserId: 'user-1',
      workspaceId: 'workspace-1',
    })
    expect(mockGetAgentByName).toHaveBeenCalledWith(agentDo, 'agent-host-1', {
      routingRetry: { maxAttempts: 3 },
    })
    expect(mockStartBrainAudit).toHaveBeenCalledWith({
      itemId: 'item-42',
      text: 'Alice at Acme leads Project Atlas.',
      workspaceId: 'workspace-1',
    })
  })

  it('does not call the AgentDO when indexing fails', async () => {
    await runDeferredBrainIndexAndAudit(
      Effect.fail(new HelixError({ message: 'index failed' })),
    )

    expect(mockGetAgentByName).not.toHaveBeenCalled()
    expect(mockLogError).toHaveBeenCalledWith(
      'brain file deferred indexing failed',
      expect.objectContaining({ message: 'index failed' }),
    )
    expect(mockUpdateIndexStatus).toHaveBeenNthCalledWith(1, {
      itemId: ItemId.make('item-42'),
      tenantId: WorkspaceId.make('workspace-1'),
      status: 'processing',
    })
    expect(mockUpdateIndexStatus).toHaveBeenNthCalledWith(2, {
      itemId: ItemId.make('item-42'),
      tenantId: WorkspaceId.make('workspace-1'),
      status: 'failed',
      error: 'index failed',
    })
  })

  it('keeps indexed content when default-agent recovery is denied', async () => {
    mockEnsureAgentRow.mockResolvedValueOnce(
      Result.err(new Error('setup recovery denied')),
    )
    await expect(
      runDeferredBrainIndexAndAudit(Effect.succeed(indexedItem)),
    ).resolves.toBeUndefined()
    expect(mockStartBrainAudit).not.toHaveBeenCalled()
    expect(mockUpdateIndexStatus).toHaveBeenCalledTimes(1)
    expect(mockLogError).toHaveBeenCalledWith(
      'brain file deferred audit failed',
      expect.objectContaining({ itemId: 'item-42' }),
    )
  })

  it('logs AgentDO failures without rejecting the deferred task', async () => {
    mockStartBrainAudit.mockRejectedValueOnce(new Error('model unavailable'))

    await expect(
      runDeferredBrainIndexAndAudit(Effect.succeed(indexedItem)),
    ).resolves.toBeUndefined()
    expect(mockLogError).toHaveBeenCalledWith(
      'brain file deferred audit failed',
      expect.objectContaining({
        itemId: 'item-42',
        message: 'model unavailable',
      }),
    )
  })
})
