import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '@/lib/server/db'
import type { AppEnv } from '@/lib/server/env'
import { ConnectorSyncError } from './errors'

const claimConnectorRun = vi.hoisted(() => vi.fn())
const clearConnectorChoice = vi.hoisted(() => vi.fn())
const clearConnectorItems = vi.hoisted(() => vi.fn())
const connectorRunIsCurrent = vi.hoisted(() => vi.fn())
const deleteConnectorItem = vi.hoisted(() => vi.fn())
const listConnectorItems = vi.hoisted(() => vi.fn())
const withConnectorOwnerLock = vi.hoisted(() => vi.fn())
const deleteConnectorDocument = vi.hoisted(() => vi.fn())
const runPromise = vi.hoisted(() => vi.fn())

vi.mock('./queries', () => ({
  claimConnectorRun,
  clearConnectorChoice,
  clearConnectorItems,
  connectorRunIsCurrent,
  deleteConnectorItem,
  listConnectorItems,
  withConnectorOwnerLock,
}))

vi.mock('./write', () => ({
  deleteConnectorDocument,
}))

vi.mock('effect', async () => {
  const actual = await vi.importActual<typeof import('effect')>('effect')
  return {
    ...actual,
    Effect: {
      ...actual.Effect,
      runPromise,
      provide: actual.Effect.provide,
      gen: actual.Effect.gen,
    },
  }
})

vi.mock('@garden/brain/services/web', () => ({
  makeWebBrainLive: () => ({}),
}))

vi.mock('@garden/brain/services/brain', () => ({
  Brain: { pipe: () => ({}) },
}))

const { disconnectConnectorSync } = await import('./disconnect')

const owner = {
  workspaceId: 'ws',
  userId: 'user',
  connector: 'google_drive',
}

const env = {
  HELIX_URL: 'https://helix.example',
  HELIX_API_KEY: 'key',
  AI: {} as AppEnv['AI'],
  BRAIN_FILES: {} as AppEnv['BRAIN_FILES'],
}

describe('disconnectConnectorSync', () => {
  beforeEach(() => {
    claimConnectorRun.mockReset().mockResolvedValue('claimed')
    clearConnectorChoice.mockReset().mockResolvedValue(undefined)
    clearConnectorItems.mockReset().mockResolvedValue(undefined)
    connectorRunIsCurrent.mockReset().mockResolvedValue(true)
    deleteConnectorItem.mockReset().mockResolvedValue(undefined)
    listConnectorItems.mockReset()
    withConnectorOwnerLock
      .mockReset()
      .mockImplementation(
        async (
          _db: unknown,
          _owner: unknown,
          run: (tx: unknown) => Promise<unknown>,
        ) => run({}),
      )
    deleteConnectorDocument.mockReset()
    runPromise.mockReset().mockResolvedValue(undefined)
  })

  it('clears the choice before Brain deletes so a mid-cleanup save survives', async () => {
    listConnectorItems.mockResolvedValue([
      { itemId: 'a', version: '1', brainKey: 'c6:google_drive:user:a' },
    ])
    const order: string[] = []
    clearConnectorChoice.mockImplementation(async () => {
      order.push('choice')
    })
    runPromise.mockImplementation(async () => {
      order.push('brain')
    })
    clearConnectorItems.mockImplementation(async () => {
      order.push('items')
    })

    const result = await disconnectConnectorSync(env, {} as Db, owner)

    expect(result.isOk()).toBe(true)
    expect(order).toEqual(['choice', 'brain', 'items'])
  })

  it('keeps successful ledger deletes when a later Brain delete fails', async () => {
    listConnectorItems.mockResolvedValue([
      { itemId: 'a', version: '1', brainKey: 'c6:google_drive:user:a' },
      { itemId: 'b', version: '1', brainKey: 'c6:google_drive:user:b' },
    ])
    runPromise
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('brain down'))

    const result = await disconnectConnectorSync(env, {} as Db, owner)

    expect(result.isErr()).toBe(true)
    expect(result.isErr() && result.error).toBeInstanceOf(ConnectorSyncError)
    expect(deleteConnectorItem).toHaveBeenCalledOnce()
    expect(deleteConnectorItem).toHaveBeenCalledWith({}, owner, 'a')
    expect(clearConnectorChoice).toHaveBeenCalledOnce()
    expect(clearConnectorItems).not.toHaveBeenCalled()
  })

  it('clears remaining items after every Brain delete succeeds', async () => {
    listConnectorItems.mockResolvedValue([
      { itemId: 'a', version: '1', brainKey: 'c6:google_drive:user:a' },
    ])
    runPromise.mockResolvedValue(undefined)

    const result = await disconnectConnectorSync(env, {} as Db, owner)

    expect(result.isOk()).toBe(true)
    expect(deleteConnectorItem).toHaveBeenCalledWith({}, owner, 'a')
    expect(clearConnectorChoice).toHaveBeenCalledOnce()
    expect(clearConnectorItems).toHaveBeenCalledOnce()
    expect(claimConnectorRun).toHaveBeenCalledWith(
      {},
      owner,
      expect.stringMatching(/^disconnect:/),
      expect.any(Number),
    )
  })

  it('fails when a newer run supersedes the final item clear', async () => {
    listConnectorItems.mockResolvedValue([
      { itemId: 'a', version: '1', brainKey: 'c6:google_drive:user:a' },
    ])
    runPromise.mockResolvedValue(undefined)
    connectorRunIsCurrent
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)

    const result = await disconnectConnectorSync(env, {} as Db, owner)

    expect(result.isErr()).toBe(true)
    expect(clearConnectorItems).not.toHaveBeenCalled()
  })
})
