import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveConnectorWritePermissionRequests } from './permission-request'

type RequestRow = {
  id: string
  agentId: string
  capabilityId: string
  argsJson: unknown
  issueId: string | null
  toolCallId: string
  expiresAt: Date | null
}

function chainableTerminal(rows: unknown[]) {
  return {
    where: vi.fn(() => Promise.resolve(rows)),
  }
}

function createDb(args: {
  referenceRow: RequestRow
  matchingRows: RequestRow[]
  updatedRows: Array<{
    id: string
    agentId: string
    argsJson: unknown
    capabilityId: string | null
    toolCallId: string
  }>
  /** Rows the UPDATE skipped, as they read back inside the same transaction. */
  omittedRows?: Array<{ status: string; toolCallId: string }>
}) {
  const insertedValues: unknown[] = []
  let selectCalls = 0

  return {
    insertedValues,
    db: {
      select: vi.fn(() => {
        selectCalls += 1
        if (selectCalls === 1) {
          return {
            from: vi.fn(() => ({
              innerJoin: vi.fn(() => ({
                where: vi.fn(() => ({
                  limit: vi.fn(() => Promise.resolve([args.referenceRow])),
                })),
              })),
            })),
          }
        }
        return {
          from: vi.fn(() => chainableTerminal(args.matchingRows)),
        }
      }),
      transaction: vi.fn(
        async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
          const tx = {
            update: () => ({
              set: () => ({
                where: () => ({
                  returning: () => Promise.resolve(args.updatedRows),
                }),
              }),
            }),
            select: () => ({
              from: () => chainableTerminal(args.omittedRows ?? []),
            }),
            insert: () => ({
              values: (rows: unknown) => {
                insertedValues.push(rows)
                return Promise.resolve()
              },
            }),
          }
          return fn(tx)
        },
      ),
    },
  }
}

const baseRow = (
  overrides: Partial<RequestRow> & Pick<RequestRow, 'id' | 'toolCallId'>,
): RequestRow => ({
  agentId: 'agent-1',
  capabilityId: 'capability-1',
  argsJson: { comment: 'hello' },
  issueId: null,
  expiresAt: null,
  ...overrides,
})

describe('resolveConnectorWritePermissionRequests audit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('writes an approved audit row when the resolution approves', async () => {
    const toolCallId = 'tool-call-1'
    const referenceRow = baseRow({
      id: 'request-1',
      toolCallId,
    })
    const { db, insertedValues } = createDb({
      referenceRow,
      matchingRows: [referenceRow],
      updatedRows: [
        {
          id: referenceRow.id,
          agentId: referenceRow.agentId,
          argsJson: referenceRow.argsJson,
          capabilityId: referenceRow.capabilityId,
          toolCallId,
        },
      ],
    })

    const result = await resolveConnectorWritePermissionRequests({
      approved: true,
      actorUserId: 'user-1',
      db: db as never,
      toolCallId,
      workspaceId: 'workspace-1',
    })

    expect(result.isOk()).toBe(true)
    expect(insertedValues).toHaveLength(1)
    expect(insertedValues[0]).toEqual([
      expect.objectContaining({
        workspaceId: 'workspace-1',
        agentId: 'agent-1',
        capabilityId: 'capability-1',
        toolCallId,
        resultStatus: 'approved',
        error: null,
      }),
    ])
  })

  it('writes a denied audit row when the resolution denies', async () => {
    const toolCallId = 'tool-call-2'
    const referenceRow = baseRow({
      id: 'request-2',
      toolCallId,
      agentId: 'agent-2',
      capabilityId: 'capability-2',
      argsJson: { comment: 'bye' },
    })
    const { db, insertedValues } = createDb({
      referenceRow,
      matchingRows: [referenceRow],
      updatedRows: [
        {
          id: referenceRow.id,
          agentId: referenceRow.agentId,
          argsJson: referenceRow.argsJson,
          capabilityId: referenceRow.capabilityId,
          toolCallId,
        },
      ],
    })

    const result = await resolveConnectorWritePermissionRequests({
      approved: false,
      actorUserId: 'user-1',
      db: db as never,
      toolCallId,
      workspaceId: 'workspace-1',
    })

    expect(result.isOk()).toBe(true)
    expect(insertedValues).toHaveLength(1)
    expect(insertedValues[0]).toEqual([
      expect.objectContaining({
        resultStatus: 'denied',
        error: 'User denied approval',
      }),
    ])
  })

  it('resolves a live sibling and rejects expired ones without approving them', async () => {
    const expiredRow = baseRow({
      id: 'request-expired',
      toolCallId: 'tool-call-expired',
      argsJson: { comment: 'same' },
      expiresAt: new Date(Date.now() - 1000),
    })
    const liveRow = baseRow({
      id: 'request-live',
      toolCallId: 'tool-call-live',
      argsJson: { comment: 'same' },
    })
    const { db, insertedValues } = createDb({
      referenceRow: expiredRow,
      matchingRows: [expiredRow, liveRow],
      updatedRows: [
        {
          id: liveRow.id,
          agentId: liveRow.agentId,
          argsJson: liveRow.argsJson,
          capabilityId: liveRow.capabilityId,
          toolCallId: liveRow.toolCallId,
        },
      ],
    })

    const result = await resolveConnectorWritePermissionRequests({
      approved: true,
      actorUserId: 'user-1',
      db: db as never,
      permissionRequestId: expiredRow.id,
      workspaceId: 'workspace-1',
    })

    expect(result.isOk()).toBe(true)
    if (result.isErr()) return
    expect(result.value.permissionRequestIds).toEqual([liveRow.id])
    expect(result.value.toolCallIds).toEqual([liveRow.toolCallId])
    expect(result.value.expiredToolCallIds).toEqual([expiredRow.toolCallId])
    expect(insertedValues).toHaveLength(1)
    expect(insertedValues[0]).toEqual([
      expect.objectContaining({ toolCallId: liveRow.toolCallId }),
    ])
  })

  it('reports a request that expires before the update as expired, not resolved', async () => {
    // Live at lookup, excluded by the UPDATE's database-clock predicate.
    const referenceRow = baseRow({
      id: 'request-3',
      toolCallId: 'tool-call-3',
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { db, insertedValues } = createDb({
      referenceRow,
      matchingRows: [referenceRow],
      updatedRows: [],
      omittedRows: [{ status: 'pending', toolCallId: referenceRow.toolCallId }],
    })

    const result = await resolveConnectorWritePermissionRequests({
      approved: true,
      actorUserId: 'user-1',
      db: db as never,
      toolCallId: referenceRow.toolCallId,
      workspaceId: 'workspace-1',
    })

    expect(result.isOk()).toBe(true)
    if (result.isErr()) return
    expect(result.value.permissionRequestIds).toEqual([])
    expect(result.value.toolCallIds).toEqual([])
    expect(result.value.settledToolCalls).toEqual([])
    expect(result.value.expiredToolCallIds).toEqual([referenceRow.toolCallId])
    expect(insertedValues).toHaveLength(0)
  })

  it('reports a concurrent decision with the decision that was stored', async () => {
    const referenceRow = baseRow({
      id: 'request-5',
      toolCallId: 'tool-call-5',
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { db, insertedValues } = createDb({
      referenceRow,
      matchingRows: [referenceRow],
      updatedRows: [],
      omittedRows: [
        { status: 'approved', toolCallId: referenceRow.toolCallId },
      ],
    })

    const result = await resolveConnectorWritePermissionRequests({
      approved: false,
      actorUserId: 'user-2',
      db: db as never,
      toolCallId: referenceRow.toolCallId,
      workspaceId: 'workspace-1',
    })

    expect(result.isOk()).toBe(true)
    if (result.isErr()) return
    expect(result.value.toolCallIds).toEqual([])
    expect(result.value.expiredToolCallIds).toEqual([])
    expect(result.value.settledToolCalls).toEqual([
      { approved: true, toolCallId: referenceRow.toolCallId },
    ])
    // The first approver's transaction wrote the audit row.
    expect(insertedValues).toHaveLength(0)
  })

  it('resolves nothing when every sibling already expired', async () => {
    const expiredRow = baseRow({
      id: 'request-4',
      toolCallId: 'tool-call-4',
      expiresAt: new Date(Date.now() - 1000),
    })
    const { db, insertedValues } = createDb({
      referenceRow: expiredRow,
      matchingRows: [expiredRow],
      updatedRows: [],
    })

    const result = await resolveConnectorWritePermissionRequests({
      approved: true,
      actorUserId: 'user-1',
      db: db as never,
      toolCallId: expiredRow.toolCallId,
      workspaceId: 'workspace-1',
    })

    expect(result.isOk()).toBe(true)
    if (result.isErr()) return
    expect(result.value.permissionRequestIds).toEqual([])
    expect(result.value.expiredToolCallIds).toEqual([expiredRow.toolCallId])
    expect(insertedValues).toHaveLength(0)
  })
})
