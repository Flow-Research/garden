import { startTestDb } from '@garden/db/testing'
import * as schema from '@garden/db/schema'
import { Brain } from '@garden/brain/services/brain'
import type * as BrainModule from '@garden/brain/services/brain'
import type * as ControlPlane from '@/lib/server/control-plane'
import { makeWebBrainLive } from '@garden/brain/services/web'
import { HelixError } from '@garden/brain/errors'
import {
  lockNotesFile,
  notifyNotesChange,
} from '@/lib/server/meeting-source/notes-change'
import { drainBrainPublishJobs } from '@/lib/server/brain-publish/drain'
import { Result } from 'better-result'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Cause, DateTime, Effect, Layer } from 'effect'
import { HttpClientRequest, HttpClientResponse } from 'effect/unstable/http'
import { ItemId, Kind } from '@garden/brain/domain'
import type { AppRequestContext } from '@/lib/server/context'
import { bindAppEnv, type AppEnv } from '@/lib/server/env'
import { resolveBrainProposal } from './resolve'
import { Route as EditRoute } from './edit'
import { Route as ResolveRoute } from './resolve'
import { invokeRouteHandler } from '@/test/route-handler'

const mockRequireAppRequestContext = vi.hoisted(() => vi.fn())
const mockRequireWorkspaceContext = vi.hoisted(() => vi.fn())
const mockArchiveInboxItemsByKey = vi.hoisted(() => vi.fn())
const mockRead = vi.hoisted(() => vi.fn())
const mockAddItem = vi.hoisted(() => vi.fn())
const mockLink = vi.hoisted(() => vi.fn())
const mockNeighborhood = vi.hoisted(() => vi.fn())
const mockNotes = vi.hoisted(() => vi.fn())
const mockAddText = vi.hoisted(() => vi.fn())
const mockRunBrainPublishDrain = vi.hoisted(() => vi.fn())

vi.mock('@/lib/server/brain-publish/run', () => ({
  runBrainPublishDrain: mockRunBrainPublishDrain,
}))

vi.mock('@/lib/server/context', () => ({
  requireAppRequestContext: mockRequireAppRequestContext,
}))

vi.mock('@/lib/server/control-plane', async (importOriginal) => {
  const actual = await importOriginal<typeof ControlPlane>()
  return { ...actual, requireWorkspaceContext: mockRequireWorkspaceContext }
})

vi.mock('@garden/db/inbox', () => ({
  archiveInboxItemsByKey: mockArchiveInboxItemsByKey,
}))

vi.mock('@garden/brain/services/web', async () => {
  const { Brain: BrainService } = await vi.importActual<typeof BrainModule>(
    '@garden/brain/services/brain',
  )
  const unused = () => Effect.die('unused Brain operation')
  return {
    makeWebBrainLive: () =>
      Layer.succeed(
        BrainService,
        BrainService.of({
          ensureIndexes: () => Effect.void,
          addItem: mockAddItem,
          addText: (input) => mockAddText(input),
          updateIndexStatus: () => Effect.die('unused updateIndexStatus'),
          readNoteByCanonicalKey: (input) =>
            input.type === 'decision' ? Effect.succeed(null) : mockNotes(input),
          deleteMeeting: () => Effect.die('unused deleteMeeting'),
          deleteItemByKey: () => Effect.die('unused deleteItemByKey'),
          deleteMeetingNotes: () => Effect.die('unused deleteMeetingNotes'),
          deleteFile: () => Effect.die('unused deleteFile'),
          replaceFileContent: () => Effect.die('unused replaceFileContent'),
          updateItemMetadata: () => Effect.die('unused updateItemMetadata'),
          index: () => Effect.die('unused index'),
          read: mockRead,
          readFileItem: () => Effect.die('unused readFileItem'),
          search: () => Effect.die('unused search'),
          listFiles: () => Effect.die('unused listFiles'),
          linkSections: unused,
          sectionsOf: unused,
          observeMention: () => Effect.die('unused observeMention'),
          unlinkItems: () => Effect.die('unused unlinkItems'),
          linkItems: mockLink,
          neighborhood: mockNeighborhood,
          readFile: () => Effect.die('unused readFile'),
        }),
      ),
  }
})

const workspaceId = '00000000-0000-4000-8000-000000000001'
const proposalId = '00000000-0000-4000-8000-000000000002'
const ownerId = '00000000-0000-4000-8000-000000000003'
const otherId = '00000000-0000-4000-8000-000000000004'

const proposalRow = () => ({
  id: proposalId,
  workspaceId,
  runId: 'run-1',
  claimHash: 'hash-1',
  claim: 'Alice prefers short replies.',
  kind: 'preference',
  proposalType: 'knowledge',
  confidence: 0.9,
  scope: { kind: 'user' as const, userId: ownerId },
  assignedReviewerId: ownerId,
  status: 'pending',
})

function fakeDb(
  row: Omit<ReturnType<typeof proposalRow>, 'scope' | 'assignedReviewerId'> & {
    assignedReviewerId: string | null
    scope: { kind: 'org' } | { kind: 'user'; userId: string }
  },
  options: {
    claimedRows?: Array<{ id: string }>
    currentStatus?: string
  } = {},
) {
  const updates: Array<Record<string, unknown>> = []
  const claimedRows = options.claimedRows ?? [{ id: row.id }]
  let selectCalls = 0
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => {
            selectCalls += 1
            if (selectCalls === 1) return [row]
            return [
              {
                status:
                  options.currentStatus === undefined
                    ? row.status
                    : options.currentStatus,
              },
            ]
          }),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((payload: Record<string, unknown>) => {
        updates.push(payload)
        return {
          where: vi.fn(() => ({
            returning: vi.fn(async () => claimedRows),
          })),
        }
      }),
    })),
  }
  return { db, updates }
}

function approveRequest() {
  return new Request(
    `https://garden.test/api/brain/proposals/${proposalId}/resolve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    },
  )
}

async function postResolve(args: { db: unknown; userId: string }) {
  mockRequireAppRequestContext.mockReturnValueOnce({ db: async () => args.db })
  mockRequireWorkspaceContext.mockResolvedValueOnce({
    session: { user: { id: args.userId } },
    workspaceId,
  })
  return resolveBrainProposal({
    context: {} as AppRequestContext,
    request: approveRequest(),
    params: { id: proposalId },
  })
}

describe('resolveBrainProposal user scope', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    bindAppEnv({ HELIX_URL: 'http://localhost:6968' } as AppEnv)
    mockRunBrainPublishDrain.mockResolvedValue(
      Result.ok({ claimed: 1, published: 1 }),
    )
    mockAddText.mockImplementation((input) =>
      Effect.succeed({
        id: ItemId.make('item-1'),
        tenantId: input.tenantId,
        kind: input.kind ?? Kind.make('note'),
        label: input.label,
        indexed: true,
        origin: {
          actor: input.actor,
          at: DateTime.makeUnsafe(new Date('2026-01-01T00:00:00Z')),
        },
        body: input.body,
      }),
    )
    mockArchiveInboxItemsByKey.mockResolvedValue(undefined)
  })

  it('writes the stored user scope when the scoped owner approves', async () => {
    const { db, updates } = fakeDb(proposalRow())

    const response = await postResolve({ db, userId: ownerId })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: 'approved',
    })
    expect(mockAddText).toHaveBeenCalledOnce()
    expect(mockAddText.mock.calls[0]?.[0]).toMatchObject({
      scope: { kind: 'user', userId: ownerId },
    })
    expect(updates).toMatchObject([{ status: 'approved', decidedBy: ownerId }])
  })

  it('refuses to publish a decision misclassified as knowledge', async () => {
    const { db, updates } = fakeDb({ ...proposalRow(), kind: ' Decision ' })
    const response = await postResolve({ db, userId: ownerId })
    expect(response.status).toBe(409)
    expect(mockAddText).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  })

  it('returns 404 and writes nothing when another user approves', async () => {
    const { db, updates } = fakeDb(proposalRow())

    const response = await postResolve({ db, userId: otherId })

    expect(response.status).toBe(404)
    await expect(response.json()).resolves.toMatchObject({
      error: 'Proposal not found',
    })
    expect(mockAddText).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
    expect(mockArchiveInboxItemsByKey).not.toHaveBeenCalled()
  })

  it('enforces the stored reviewer assignment independently of proposal scope', async () => {
    const { db, updates } = fakeDb({
      ...proposalRow(),
      scope: { kind: 'org' },
      assignedReviewerId: ownerId,
    })

    const response = await postResolve({ db, userId: otherId })

    expect(response.status).toBe(404)
    expect(updates).toHaveLength(0)
    expect(mockAddText).not.toHaveBeenCalled()
  })
  it('leaves an unassigned proposal unavailable for approval', async () => {
    const { db, updates } = fakeDb({
      ...proposalRow(),
      assignedReviewerId: null,
    })

    const response = await postResolve({ db, userId: ownerId })

    expect(response.status).toBe(404)
    expect(updates).toHaveLength(0)
    expect(mockAddText).not.toHaveBeenCalled()
  })

  it('does not allow resolving a superseded proposal', async () => {
    const { db, updates } = fakeDb({
      ...proposalRow(),
      status: 'superseded',
    })

    const response = await postResolve({ db, userId: ownerId })

    expect(response.status).toBe(409)
    expect(updates).toHaveLength(0)
    expect(mockAddText).not.toHaveBeenCalled()
  })

  it('does not write to the brain when a concurrent approve already claimed the row', async () => {
    const { db, updates } = fakeDb(proposalRow(), {
      claimedRows: [],
      currentStatus: 'approved',
    })

    const response = await postResolve({ db, userId: ownerId })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      status: 'approved',
    })
    expect(mockAddText).not.toHaveBeenCalled()
    expect(mockArchiveInboxItemsByKey).toHaveBeenCalledOnce()
    expect(updates).toMatchObject([{ status: 'approved' }])
  })
})

it('publishes only the reviewed version and retries the same approval after a transient failure', async (test) => {
  vi.clearAllMocks()
  bindAppEnv({ HELIX_URL: 'http://localhost:6968' } as AppEnv)
  const { db, cleanup } = await startTestDb()
  test.onTestFinished(cleanup)
  await db
    .insert(schema.organization)
    .values({ id: workspaceId, name: 'Review', slug: 'review' })
  await db
    .insert(schema.user)
    .values({ id: ownerId, email: 'reviewer@example.com' })
  await db.insert(schema.member).values({
    id: crypto.randomUUID(),
    organizationId: workspaceId,
    userId: ownerId,
    role: 'member',
  })
  await db.insert(schema.calendarMeeting).values({
    workspaceId,
    meetingKey: 'gcal:test',
    attendeeUserIds: [ownerId],
  })
  await db.insert(schema.meetingNotes).values({
    workspaceId,
    meetingKey: 'gcal:test',
    fileId: 'file',
    leadUserId: ownerId,
    calendarKey: 'calendar',
    googleEventId: 'event',
  })
  const scope = { kind: 'org' as const }
  const source = {
    workspaceId,
    runId: 'run',
    scope,
    confidence: 1,
    assignedReviewerId: ownerId,
    claim: 'Use blue',
  }
  await db.insert(schema.brainWriteProposal).values([
    {
      ...source,
      id: proposalId,
      kind: 'decision',
      proposalType: 'decision',
      operationKey: 'd',
      claimHash: 'd',
      sourceMeetingItemId: 'meeting',
      sourceDocumentKey: 'gdrive:file',
      sourceDocumentRevision: 'v1',
      supportingPassage: 'Use blue',
    },
    { ...source, id: otherId, kind: 'fact', operationKey: 'f', claimHash: 'f' },
    {
      ...source,
      id: crypto.randomUUID(),
      kind: 'decision',
      proposalType: 'decision',
      operationKey: 'reject-decision',
      claimHash: 'reject-decision',
      sourceMeetingItemId: 'meeting',
      sourceDocumentKey: 'gdrive:file',
      sourceDocumentRevision: 'v1',
      supportingPassage: 'Use blue',
    },
  ])
  mockRequireAppRequestContext.mockReturnValue({ db: async () => db })
  mockRequireWorkspaceContext.mockResolvedValue({
    session: { user: { id: ownerId } },
    workspaceId,
  })
  mockRead.mockImplementation((id: string) =>
    Effect.succeed({
      id,
      type: id,
      scope,
      revision: 'r1',
      canonical: { type: 'gcal', value: 'gcal:test' },
    }),
  )
  mockNotes.mockReturnValue(
    Effect.succeed({
      id: 'notes',
      scope: { kind: 'members', userIds: [ownerId] },
      body: 'Use blue',
      revision: 'v1',
    }),
  )
  mockNeighborhood.mockReturnValue(Effect.succeed({ edges: [{ to: 'notes' }] }))
  mockAddItem.mockReturnValue(Effect.succeed({ id: 'decision' }))
  mockLink.mockReturnValue(Effect.void)
  mockAddText.mockReturnValue(Effect.succeed({ id: 'decision' }))
  const brain = await Effect.runPromise(
    Brain.pipe(
      Effect.provide(
        makeWebBrainLive({
          baseUrl: 'http://localhost:6968',
          ai: { run: async () => ({ data: [] }) },
          files: { get: async () => null },
        }),
      ),
    ),
  )
  const edit = (id: string) =>
    invokeRouteHandler(EditRoute, 'PATCH', {
      context: {} as AppRequestContext,
      params: { id },
      request: new Request(
        `https://garden.test/api/brain/proposals/${id}/edit`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            claim: 'Use sky blue',
            reviewVersion: 0,
            links: { decidedByItemId: 'person', aboutProjectItemId: 'project' },
          }),
        },
      ),
    })
  const decide = (
    action: 'approve' | 'reject',
    reviewVersion: number,
    id = proposalId,
  ) =>
    (() => {
      mockRequireAppRequestContext.mockReturnValueOnce({
        db: async () => db,
        env: { HELIX_URL: 'http://localhost:6968' } as AppEnv,
        waitUntil: vi.fn(),
      })
      mockRequireWorkspaceContext.mockResolvedValueOnce({
        session: { user: { id: ownerId } },
        workspaceId,
      })
      return invokeRouteHandler(ResolveRoute, 'POST', {
        context: {} as AppRequestContext,
        params: { id },
        request: new Request('https://garden.test/resolve', {
          method: 'POST',
          body: JSON.stringify({ action, reviewVersion }),
        }),
      })
    })()
  const approve = (reviewVersion: number, id = proposalId) =>
    decide('approve', reviewVersion, id)
  expect((await edit(otherId)).status).toBe(409)
  expect((await edit(proposalId)).status).toBe(200)
  expect((await approve(0)).status).toBe(409)
  const replies = await Promise.all([approve(1), approve(1)])
  expect(replies.map((r) => r.status).sort()).toEqual([200, 409])
  expect((await edit(proposalId)).status).toBe(409)
  const rejected = await db.query.brainWriteProposal.findFirst({
    where: (row, { eq }) => eq(row.operationKey, 'reject-decision'),
  })
  if (!rejected) throw new Error('Rejected proposal fixture missing')
  expect((await decide('reject', 0, rejected.id)).status).toBe(200)
  expect(
    await db.query.brainWriteProposal.findFirst({
      where: (row, { eq }) => eq(row.id, rejected.id),
    }),
  ).toMatchObject({ status: 'rejected', decidedBy: ownerId })
  const approved = await db.query.brainWriteProposal.findFirst({
    where: (row, { eq }) => eq(row.id, proposalId),
  })
  expect(approved).toMatchObject({
    approvedVersion: 1,
    decidedBy: ownerId,
    publishStatus: 'pending',
  })
  expect(mockRunBrainPublishDrain).toHaveBeenCalledOnce()
  expect(
    await drainBrainPublishJobs({ db, brain, workspaceId: otherId }),
  ).toMatchObject({ claimed: 0 })
  mockAddItem.mockReturnValueOnce(
    Effect.fail(new HelixError({ message: 'offline', status: 503 })),
  )
  expect(await drainBrainPublishJobs({ db, brain })).toEqual({
    claimed: 1,
    published: 0,
  })
  expect(mockLink).not.toHaveBeenCalled()
  expect(await db.select().from(schema.brainPublishJob)).toMatchObject([
    { status: 'pending', leaseToken: null, lastError: expect.any(String) },
  ])
  expect(await drainBrainPublishJobs({ db, brain })).toMatchObject({
    claimed: 0,
  })
  expect((await approve(1)).status).toBe(200)
  mockLink.mockReturnValueOnce(
    Effect.fail(
      new HelixError({ message: 'timed out', cause: new Cause.TimeoutError() }),
    ),
  )
  expect(await drainBrainPublishJobs({ db, brain })).toEqual({
    claimed: 1,
    published: 0,
  })
  expect(await db.select().from(schema.brainPublishJob)).toMatchObject([
    { status: 'pending', leaseToken: null },
  ])
  expect((await approve(1)).status).toBe(200)
  const interrupted = HttpClientResponse.fromWeb(
    HttpClientRequest.get('https://helix.test'),
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError('connection reset'))
        },
      }),
    ),
  )
  const cause = await Effect.runPromise(Effect.flip(interrupted.text))
  mockLink.mockReturnValueOnce(
    Effect.fail(new HelixError({ message: 'helix request failed', cause })),
  )
  expect(await drainBrainPublishJobs({ db, brain })).toEqual({
    claimed: 1,
    published: 0,
  })
  expect(await db.select().from(schema.brainPublishJob)).toMatchObject([
    { status: 'pending', leaseToken: null },
  ])
  expect((await approve(1)).status).toBe(200)
  for (const error of [
    new HelixError({ message: 'invalid target', cause: new TypeError() }),
    new HelixError({
      message: 'helix returned an invalid JSON response',
      cause: new SyntaxError(),
      status: 200,
    }),
  ]) {
    mockLink.mockReturnValueOnce(Effect.fail(error))
    expect(await drainBrainPublishJobs({ db, brain })).toMatchObject({
      published: 0,
    })
    expect(await db.select().from(schema.brainPublishJob)).toMatchObject([
      { status: 'failed', leaseToken: null },
    ])
    expect(mockAddText).not.toHaveBeenCalled()
    expect((await approve(1)).status).toBe(200)
  }
  expect(await drainBrainPublishJobs({ db, brain })).toEqual({
    claimed: 1,
    published: 1,
  })
  expect(mockLink.mock.calls.slice(-3).map(([link]) => link.edge)).toEqual([
    'DECIDED_IN',
    'DECIDED_BY',
    'ABOUT',
  ])
  expect(mockAddText).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'decision',
      body: 'Use sky blue',
      actor: { _tag: 'Human', userId: ownerId },
      publishDecision: expect.objectContaining({
        approvedAt: approved?.decidedAt,
      }),
    }),
  )
  expect((await approve(1)).status).toBe(409)
  expect(await db.select().from(schema.brainPublishJob)).toMatchObject([
    { status: 'published', attempts: 6, leaseToken: null },
  ])

  // Source validation can race supersession before the retry takes the file lock.
  const failedId = crypto.randomUUID()
  await db.insert(schema.brainWriteProposal).values({
    ...source,
    id: failedId,
    kind: 'decision',
    proposalType: 'decision',
    status: 'approved',
    publishStatus: 'failed',
    approvedVersion: 0,
    operationKey: failedId,
    claimHash: failedId,
    sourceMeetingItemId: 'meeting',
    sourceDocumentKey: 'gdrive:file',
    sourceDocumentRevision: 'v1',
    supportingPassage: 'Use blue',
  })
  await db.insert(schema.brainPublishJob).values({
    workspaceId,
    proposalId: failedId,
    operationKey: failedId,
    approvedVersion: 0,
    status: 'failed',
  })
  mockNotes.mockReturnValueOnce(
    Effect.promise(async () => {
      await db.transaction(async (tx) => {
        await lockNotesFile(tx, workspaceId, 'file')
        await notifyNotesChange(tx, {
          workspaceId,
          fileKey: 'gdrive:file',
          change: 'revised',
          revision: 'v2',
          meetingKeys: ['meeting'],
        })
      })
      return {
        id: 'notes',
        scope: { kind: 'members', userIds: [ownerId] },
        body: 'Use blue',
        revision: 'v1',
      }
    }),
  )
  expect((await approve(0, failedId)).status).toBe(409)
  expect(
    await db.query.brainPublishJob.findFirst({
      where: (job, { eq }) => eq(job.proposalId, failedId),
    }),
  ).toMatchObject({ status: 'failed' })
})
