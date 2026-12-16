import { Result, type Result as ResultValue } from 'better-result'
import { IssueServiceError } from '@garden/server/issues/server'
import type { Db } from '@/lib/server/db'
import {
  addReactionRow,
  removeReactionRow,
  type ReactionActor,
  type ReactionTarget,
} from '@/lib/server/queries/issues'

type ReactionRow = Awaited<ReturnType<typeof addReactionRow>>

/**
 * Stores a reaction for `POST /api/issues/$id/reactions` and
 * `POST /api/comments/$id/reactions`. Adding the same emoji twice returns the
 * existing row.
 */
export async function addReaction(
  db: Db,
  input: {
    workspaceId: string
    target: ReactionTarget
    actor: ReactionActor
    emoji: string
  },
): Promise<ResultValue<ReactionRow, IssueServiceError>> {
  return await Result.tryPromise({
    try: async () => await addReactionRow(db, input),
    catch: (cause) =>
      new IssueServiceError({
        code: 'db_error',
        message: 'add reaction failed',
        cause,
      }),
  })
}

/** Removes the actor's reaction with this emoji, for the `DELETE` routes. */
export async function removeReaction(
  db: Db,
  input: { target: ReactionTarget; actor: ReactionActor; emoji: string },
): Promise<ResultValue<void, IssueServiceError>> {
  return await Result.tryPromise({
    try: async () => await removeReactionRow(db, input),
    catch: (cause) =>
      new IssueServiceError({
        code: 'db_error',
        message: 'remove reaction failed',
        cause,
      }),
  })
}
