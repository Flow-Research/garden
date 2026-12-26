import type { BrainItem, WorkspaceId } from '@garden/brain/domain'
import type { HelixError, WriteConflict } from '@garden/brain/errors'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import { upsertPerson } from '@garden/brain/services/person'
import { member, user } from '@garden/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { Effect, Exit, Schema } from 'effect'
import type { Db } from './db'

/** Reports a failure to lock, read, or complete the Postgres transaction. */
export class BrainPersonDatabaseError extends Schema.TaggedError<BrainPersonDatabaseError>()(
  'BrainPersonDatabaseError',
  { message: Schema.String, cause: Schema.Defect() },
) {}

type BrainPersonWriteOutcome =
  | { readonly kind: 'not_member' }
  | { readonly kind: 'written'; readonly person: BrainItem }

/**
 * Writes a workspace member's Person from their current database name.
 * The Helix `source_key` equality index permits duplicates, so writers for
 * the same workspace and user share a transaction-scoped advisory lock.
 */
export const writeBrainPerson = Effect.fn('BrainPerson.write')(
  function* (input: {
    db: Db
    brain: BrainShape
    workspaceId: WorkspaceId
    userId: string
  }) {
    const { db, brain, workspaceId, userId } = input
    const result = yield* Effect.tryPromise({
      try: () =>
        db.transaction<
          Exit.Exit<BrainPersonWriteOutcome, HelixError | WriteConflict>
        >(async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['garden.brain-person', workspaceId, userId])}, 0))`,
          )
          const [membership] = await tx
            .select({ name: user.name })
            .from(user)
            .innerJoin(member, eq(member.userId, user.id))
            .where(
              and(eq(user.id, userId), eq(member.organizationId, workspaceId)),
            )
          if (membership === undefined) {
            return Exit.succeed({ kind: 'not_member' })
          }

          // One Postgres connection stays checked out until Helix finishes.
          return await Effect.runPromiseExit(
            upsertPerson({ workspaceId, userId, name: membership.name }).pipe(
              Effect.provideService(Brain, brain),
              Effect.map(
                (person): BrainPersonWriteOutcome => ({
                  kind: 'written',
                  person,
                }),
              ),
            ),
          )
        }),
      catch: (cause) =>
        new BrainPersonDatabaseError({
          message: 'Failed to complete the Brain Person transaction.',
          cause,
        }),
    })
    return yield* result
  },
)
