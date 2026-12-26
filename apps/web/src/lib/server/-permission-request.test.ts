import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveConnectorWritePermissionRequests } from './permission-request'

type RequestRow = {
  id: string
  agentId: string
  capabilityId: string
  argsJson: unknown
  issueId: string | null
  toolCallId: string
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
  /** Every request for the tool call, as read back after the UPDATE. */
  callRequests: Array<{ status: string; isExpired: boolean }>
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
            execute: vi.fn(() => Promise.resolve([])),
            update: () => ({
              set: () => ({
                where: () => ({
                  returning: () => Promise.resolve(args.updatedRows),
                }),
              }),
            }),
            selectDistinctOn: () => ({
              from: () => ({
                where: () => ({
                  orderBy: () => Promise.resolve(args.callRequests),
                }),
              }),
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
      callRequests: [{ status: 'approved', isExpired: false }],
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
      callRequests: [{ status: 'denied', isExpired: false }],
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

  it('reports a request that expires before the update as expired, not resolved', async () => {
    // Live at lookup, excluded by the UPDATE's database-clock predicate.
    const referenceRow = baseRow({
      id: 'request-3',
      toolCallId: 'tool-call-3',
    })
    const { db, insertedValues } = createDb({
      referenceRow,
      matchingRows: [referenceRow],
      updatedRows: [],
      callRequests: [{ status: 'pending', isExpired: true }],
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
    })
    const { db, insertedValues } = createDb({
      referenceRow,
      matchingRows: [referenceRow],
      updatedRows: [],
      callRequests: [{ status: 'approved', isExpired: false }],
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
})
