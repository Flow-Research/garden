import { Kind, WorkspaceId } from '@garden/brain/domain'
import { userScope } from '@garden/brain/domain/scope'
import type { BrainShape } from '@garden/brain/services/brain'
import { DateTime, Effect } from 'effect'
import { connectorSyncBrainKey } from './keys'
import type { ConnectorSyncOwner } from './types'

export const writeConnectorDocument = (
  brain: BrainShape,
  owner: ConnectorSyncOwner,
  item: { itemId: string; label: string; body: string },
) =>
  Effect.gen(function* () {
    const key = connectorSyncBrainKey(
      owner.connector,
      owner.userId,
      item.itemId,
    )
    const tenantId = WorkspaceId.make(owner.workspaceId)
    const existing = yield* brain.readNoteByCanonicalKey({
      tenantId,
      key,
      type: 'document',
      canonicalType: 'c6',
    })
    yield* brain.addItem(
      {
        tenantId,
        kind: Kind.make('note'),
        type: 'document',
        label: item.label,
        body: item.body,
        canonical: { type: 'c6', value: key },
        scope: userScope(owner.userId),
        origin: {
          actor: { _tag: 'Human', userId: owner.userId },
          at: yield* DateTime.now,
        },
      },
      existing === null
        ? { ifRevision: null }
        : { ifRevision: existing.revision ?? '' },
    )
    return key
  })

export const deleteConnectorDocument = (
  brain: BrainShape,
  owner: ConnectorSyncOwner,
  brainKey: string,
) =>
  brain.deleteItemByKey({
    tenantId: WorkspaceId.make(owner.workspaceId),
    canonicalValue: brainKey,
  })
