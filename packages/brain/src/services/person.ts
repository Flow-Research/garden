import { DateTime, Effect } from 'effect'
import { Kind, type BrainItem, type WorkspaceId } from '../domain/items.ts'
import { orgScope } from '../domain/scope.ts'
import type { HelixError, WriteConflict } from '../errors.ts'
import { Brain } from './Brain.ts'

/** Returns the canonical source key for a Garden user. */
export const personSourceKey = (userId: string): string => `user:${userId}`

/** Creates or refreshes a workspace Person from the member's current name. */
export const upsertPerson: (input: {
  workspaceId: WorkspaceId
  userId: string
  name: string
}) => Effect.Effect<BrainItem, HelixError | WriteConflict, Brain> = Effect.fn(
  'Brain.upsertPerson',
)(function* ({ workspaceId, userId, name }) {
  const brain = yield* Brain
  const at = yield* DateTime.now
  return yield* brain.addItem(
    {
      tenantId: workspaceId,
      kind: Kind.make('note'),
      type: 'person',
      label: name,
      canonical: { type: 'user', value: personSourceKey(userId) },
      scope: orgScope(),
      origin: { actor: { _tag: 'Human', userId }, at },
    },
    'update',
  )
})
